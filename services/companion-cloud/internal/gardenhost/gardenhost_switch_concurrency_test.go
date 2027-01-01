package gardenhost

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

type putNotifyBlobStore struct {
	storage.BlobStore
	mu    sync.Mutex
	onPut func(key string)
}

func (p *putNotifyBlobStore) SetOnPut(fn func(key string)) {
	p.mu.Lock()
	p.onPut = fn
	p.mu.Unlock()
}

func (p *putNotifyBlobStore) Put(ctx context.Context, key string, data []byte) error {
	if err := p.BlobStore.Put(ctx, key, data); err != nil {
		return err
	}
	p.mu.Lock()
	cb := p.onPut
	p.mu.Unlock()
	if cb != nil {
		cb(key)
	}
	return nil
}

func isGardenPGDeadlock(err error) bool {
	if err == nil {
		return false
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "40P01" {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "deadlock")
}

func assertActiveReleaseLive(t *testing.T, ctx context.Context, db *storage.DB, blobs storage.BlobStore, slug, gardenID string, httpBaseURL string) {
	t.Helper()
	var status, activeVersion string
	if err := db.QueryRow(ctx,
		`SELECT status, active_version FROM gardens WHERE id = ?`,
		gardenID,
	).Scan(&status, &activeVersion); err != nil {
		t.Fatalf("query garden %s: %v", gardenID, err)
	}
	if status != "published" || activeVersion == "" {
		t.Fatalf("garden %s unexpected state: status=%q active_version=%q", slug, status, activeVersion)
	}
	var manifestJSON string
	if err := db.QueryRow(ctx,
		`SELECT manifest_json FROM garden_releases WHERE garden_id = ? AND version = ?`,
		gardenID, activeVersion,
	).Scan(&manifestJSON); err != nil {
		t.Fatalf("DANGLING active_version=%q on garden %s (missing in garden_releases): %v", activeVersion, slug, err)
	}
	var manifest map[string]manifestEntry
	if err := json.Unmarshal([]byte(manifestJSON), &manifest); err != nil {
		t.Fatalf("unmarshal active manifest for %s: %v", activeVersion, err)
	}
	if len(manifest) == 0 {
		t.Fatalf("empty manifest for active_version=%q", activeVersion)
	}
	for assetPath, entry := range manifest {
		ok, err := blobs.Exists(ctx, entry.StorageKey)
		if err != nil || !ok {
			t.Fatalf("DANGLING blob for active_version=%q asset=%q key=%q: exists=%v err=%v",
				activeVersion, assetPath, entry.StorageKey, ok, err)
		}
	}
	if httpBaseURL != "" {
		resp, err := http.Get(httpBaseURL + "/g/" + slug + "/")
		if err != nil {
			t.Fatalf("GET /g/%s/: %v", slug, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || len(body) == 0 {
			t.Fatalf("LIVE SITE OUTAGE on /g/%s/ (active_version=%q): status=%d body=%q",
				slug, activeVersion, resp.StatusCode, string(body))
		}
	}
}

func TestP1_1_SwitchVersionConcurrentWithPublishEvictionServiceAndHTTP(t *testing.T) {
	forEachGardenBackend(t, 10*1024*1024, 3, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		warmGardenPool(ctx, env.db, 16)
		if env.driver == storage.DriverPostgres {
			_, _ = env.db.Exec(ctx, `SET deadlock_timeout = '100ms'`)
		}

		baseTime := time.Date(2026, 12, 31, 1, 0, 0, 0, time.UTC)
		var clockStep atomic.Int64
		env.gardenSvc.now = func() time.Time {
			return baseTime.Add(time.Duration(clockStep.Add(1)) * time.Second)
		}

		hookedBlobs := &putNotifyBlobStore{BlobStore: env.gardenSvc.blobs}
		env.gardenSvc.blobs = hookedBlobs

		t.Run("service_level_30_rounds", func(t *testing.T) {
			suffix, err := randomHexID("")
			if err != nil {
				t.Fatalf("random suffix: %v", err)
			}
			reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("sw-svc-%s@example.test", suffix),
				Password: "strong-password-123",
			})
			if err != nil {
				t.Fatalf("register: %v", err)
			}
			if _, err := env.db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, reg.User.ID); err != nil {
				t.Fatalf("upgrade plan: %v", err)
			}
			slug := "sw-svc-" + suffix[:10]

			mux := http.NewServeMux()
			env.gardenSvc.RegisterRoutes(mux, env.authSvc)
			srv := httptest.NewServer(env.gardenSvc.WrapCustomDomain(mux))
			defer srv.Close()

			var gardenID string
			for i := 0; i < MaxReleasesPerGarden; i++ {
				res, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
					Version: fmt.Sprintf("v-%03d", i),
					Files: []PublishFile{{
						Path:          "index.html",
						ContentBase64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("<h1>release v-%03d</h1>", i))),
					}},
				})
				if err != nil {
					t.Fatalf("seed v-%03d: %v", i, err)
				}
				gardenID = res.Garden.ID
			}

			const rounds = 30
			var switchOK, switch404 atomic.Int32
			for r := 0; r < rounds; r++ {
				evictVersion := fmt.Sprintf("v-%03d", r)
				nextVersion := fmt.Sprintf("v-%03d", MaxReleasesPerGarden+r)

				// Fire SwitchVersion workers right as Publish finishes its blob Put
				// and enters WithTx so the READ COMMITTED eviction window collides directly.
				ready := make(chan struct{})
				var once sync.Once
				hookedBlobs.SetOnPut(func(_ string) {
					once.Do(func() { close(ready) })
				})

				const switchWorkers = 4
				var wg sync.WaitGroup
				wg.Add(1 + switchWorkers)
				go func() {
					defer wg.Done()
					defer once.Do(func() { close(ready) })
					if _, pubErr := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
						Version: nextVersion,
						Files: []PublishFile{{
							Path:          "index.html",
							ContentBase64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("<h1>release %s</h1>", nextVersion))),
						}},
					}); pubErr != nil {
						if isGardenPGDeadlock(pubErr) {
							t.Errorf("round %d Publish DEADLOCK (40P01): %v", r, pubErr)
						} else {
							t.Errorf("round %d Publish unexpected err: %v", r, pubErr)
						}
					}
				}()
				for w := 0; w < switchWorkers; w++ {
					go func(worker int) {
						defer wg.Done()
						<-ready
						if worker > 0 {
							time.Sleep(time.Duration(worker*200) * time.Microsecond)
						}
						_, swErr := env.gardenSvc.SwitchVersion(ctx, reg.User.ID, slug, evictVersion)
						switch {
						case swErr == nil:
							switchOK.Add(1)
						case errors.Is(swErr, ErrReleaseNotFound):
							switch404.Add(1)
						case isGardenPGDeadlock(swErr):
							t.Errorf("round %d worker %d SwitchVersion DEADLOCK (40P01): %v", r, worker, swErr)
						default:
							t.Errorf("round %d worker %d SwitchVersion unexpected err: %v", r, worker, swErr)
						}
					}(w)
				}
				wg.Wait()
				hookedBlobs.SetOnPut(nil)

				assertActiveReleaseLive(t, ctx, env.db, hookedBlobs.BlobStore, slug, gardenID, srv.URL)
			}
			if switchOK.Load()+switch404.Load() != rounds*4 {
				t.Fatalf("unexpected total SwitchVersion outcomes: ok=%d notFound=%d", switchOK.Load(), switch404.Load())
			}
		})

		t.Run("live_http_publish_vs_switch_30_rounds", func(t *testing.T) {
			suffix, err := randomHexID("")
			if err != nil {
				t.Fatalf("random suffix: %v", err)
			}
			reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
				Email:    fmt.Sprintf("sw-http-%s@example.test", suffix),
				Password: "strong-password-123",
			})
			if err != nil {
				t.Fatalf("register: %v", err)
			}
			if _, err := env.db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, reg.User.ID); err != nil {
				t.Fatalf("upgrade plan: %v", err)
			}
			slug := "sw-http-" + suffix[:10]

			mux := http.NewServeMux()
			env.gardenSvc.RegisterRoutes(mux, env.authSvc)
			srv := httptest.NewServer(env.gardenSvc.WrapCustomDomain(mux))
			defer srv.Close()

			var gardenID string
			for i := 0; i < MaxReleasesPerGarden; i++ {
				res, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
					Version: fmt.Sprintf("h-%03d", i),
					Files: []PublishFile{{
						Path:          "index.html",
						ContentBase64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("<h1>http h-%03d</h1>", i))),
					}},
				})
				if err != nil {
					t.Fatalf("seed h-%03d: %v", i, err)
				}
				gardenID = res.Garden.ID
			}

			client := srv.Client()
			const rounds = 30
			for r := 0; r < rounds; r++ {
				evictVersion := fmt.Sprintf("h-%03d", r)
				nextVersion := fmt.Sprintf("h-%03d", MaxReleasesPerGarden+r)

				pubBody, _ := json.Marshal(PublishRequest{
					Version: nextVersion,
					Files: []PublishFile{{
						Path:          "index.html",
						ContentBase64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("<h1>http %s</h1>", nextVersion))),
					}},
				})
				switchBody, _ := json.Marshal(map[string]string{"version": evictVersion})

				ready := make(chan struct{})
				var once sync.Once
				hookedBlobs.SetOnPut(func(_ string) {
					once.Do(func() { close(ready) })
				})

				const switchWorkers = 3
				var wg sync.WaitGroup
				wg.Add(1 + switchWorkers)

				go func() {
					defer wg.Done()
					defer once.Do(func() { close(ready) })
					req, _ := http.NewRequestWithContext(ctx, http.MethodPut, srv.URL+"/v1/gardens/"+slug+"/publish", bytes.NewReader(pubBody))
					req.Header.Set("Authorization", "Bearer "+reg.AccessToken)
					req.Header.Set("Content-Type", "application/json")
					resp, err := client.Do(req)
					if err != nil {
						t.Errorf("round %d PUT publish failed: %v", r, err)
						return
					}
					body, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if resp.StatusCode != http.StatusOK {
						t.Errorf("round %d PUT publish status=%d body=%s", r, resp.StatusCode, string(body))
					}
				}()

				for w := 0; w < switchWorkers; w++ {
					go func(worker int) {
						defer wg.Done()
						<-ready
						if worker > 0 {
							time.Sleep(time.Duration(worker*200) * time.Microsecond)
						}
						req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/v1/gardens/"+slug+"/switch", bytes.NewReader(switchBody))
						req.Header.Set("Authorization", "Bearer "+reg.AccessToken)
						req.Header.Set("Content-Type", "application/json")
						resp, err := client.Do(req)
						if err != nil {
							t.Errorf("round %d worker %d POST switch failed: %v", r, worker, err)
							return
						}
						body, _ := io.ReadAll(resp.Body)
						_ = resp.Body.Close()
						if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusNotFound {
							t.Errorf("round %d worker %d POST switch unexpected status=%d body=%s", r, worker, resp.StatusCode, string(body))
						}
					}(w)
				}
				wg.Wait()
				hookedBlobs.SetOnPut(nil)

				assertActiveReleaseLive(t, ctx, env.db, hookedBlobs.BlobStore, slug, gardenID, srv.URL)
			}
		})
	})
}

func TestP1_1_SiblingGardenMutatorsConcurrencyAndLockOrder(t *testing.T) {
	forEachGardenBackend(t, 10*1024*1024, 5, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		warmGardenPool(ctx, env.db, 20)
		if env.driver == storage.DriverPostgres {
			_, _ = env.db.Exec(ctx, `SET deadlock_timeout = '100ms'`)
		}

		suffix, err := randomHexID("")
		if err != nil {
			t.Fatalf("random suffix: %v", err)
		}
		regA, err := env.authSvc.Register(ctx, auth.RegisterRequest{
			Email:    fmt.Sprintf("sib-a-%s@example.test", suffix),
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register A: %v", err)
		}
		regB, err := env.authSvc.Register(ctx, auth.RegisterRequest{
			Email:    fmt.Sprintf("sib-b-%s@example.test", suffix),
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register B: %v", err)
		}
		for _, uid := range []string{regA.User.ID, regB.User.ID} {
			if _, err := env.db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, uid); err != nil {
				t.Fatalf("upgrade plan %s: %v", uid, err)
			}
		}

		slugA := "sib-a-" + suffix[:8]
		slugB := "sib-b-" + suffix[:8]
		resA, err := env.gardenSvc.Publish(ctx, regA.User.ID, config.PlanCompanionPro, slugA, PublishRequest{
			Version: "v-seed",
			Files:   []PublishFile{{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>A</h1>"))}},
		})
		if err != nil {
			t.Fatalf("seed A: %v", err)
		}
		if _, err := env.gardenSvc.Publish(ctx, regB.User.ID, config.PlanCompanionPro, slugB, PublishRequest{
			Version: "v-seed",
			Files:   []PublishFile{{Path: "index.html", ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>B</h1>"))}},
		}); err != nil {
			t.Fatalf("seed B: %v", err)
		}

		// Both users bind the same custom domain and have valid DNS TXT tokens,
		// then race VerifyCustomDomain + Publish + SwitchVersion + Unpublish + BindCustomDomain.
		sharedDomain := fmt.Sprintf("race-%s.example.org", suffix[:8])
		bindA, err := env.gardenSvc.BindCustomDomain(ctx, regA.User.ID, config.PlanCompanionPro, slugA, sharedDomain)
		if err != nil {
			t.Fatalf("bind A: %v", err)
		}
		bindB, err := env.gardenSvc.BindCustomDomain(ctx, regB.User.ID, config.PlanCompanionPro, slugB, sharedDomain)
		if err != nil {
			t.Fatalf("bind B: %v", err)
		}
		env.gardenSvc.SetResolver(fakeTXTResolver{
			records: map[string][]string{
				bindA.TXTRecordHost: {bindA.TXTRecordValue, bindB.TXTRecordValue},
			},
		})

		var (
			deadlocks atomic.Int32
			wg        sync.WaitGroup
			start     = make(chan struct{})
		)
		checkErr := func(op string, err error, allowed ...error) {
			if err == nil {
				return
			}
			for _, a := range allowed {
				if errors.Is(err, a) {
					return
				}
			}
			if isGardenPGDeadlock(err) {
				deadlocks.Add(1)
				t.Errorf("DEADLOCK (40P01) in %s: %v", op, err)
				return
			}
			t.Errorf("unexpected error in %s: %v", op, err)
		}

		// Concurrent VerifyCustomDomain from both users on the same domain.
		for _, pair := range []struct {
			uid  string
			slug string
		}{
			{regA.User.ID, slugA},
			{regB.User.ID, slugB},
		} {
			wg.Add(1)
			go func(uid, slug string) {
				defer wg.Done()
				<-start
				_, err := env.gardenSvc.VerifyCustomDomain(ctx, uid, slug)
				checkErr("VerifyCustomDomain", err, ErrDomainTaken, ErrDomainNotConfigured, ErrDomainVerifyFailed)
			}(pair.uid, pair.slug)
		}

		// Concurrent Publish, SwitchVersion, Unpublish, BindCustomDomain on user A's garden.
		payload := base64.StdEncoding.EncodeToString([]byte("<h1>concurrent</h1>"))
		for i := 0; i < 4; i++ {
			wg.Add(4)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := env.gardenSvc.Publish(ctx, regA.User.ID, config.PlanCompanionPro, slugA, PublishRequest{
					Version: fmt.Sprintf("v-c-%d", idx),
					Files:   []PublishFile{{Path: "index.html", ContentBase64: payload}},
				})
				checkErr("Publish", err)
			}(i)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := env.gardenSvc.SwitchVersion(ctx, regA.User.ID, slugA, "v-seed")
				checkErr("SwitchVersion", err, ErrReleaseNotFound)
			}(i)
			go func(idx int) {
				defer wg.Done()
				<-start
				err := env.gardenSvc.Unpublish(ctx, regA.User.ID, slugA)
				checkErr("Unpublish", err)
			}(i)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := env.gardenSvc.BindCustomDomain(ctx, regA.User.ID, config.PlanCompanionPro, slugA, fmt.Sprintf("alt-%d-%s.example.org", idx, suffix[:6]))
				checkErr("BindCustomDomain", err, ErrDomainTaken)
			}(i)
		}
		close(start)
		wg.Wait()

		if deadlocks.Load() != 0 {
			t.Fatalf("observed %d deadlocks in sibling mutators race", deadlocks.Load())
		}

		// Verify at most one garden holds a verified claim on sharedDomain.
		var verifiedCount int
		if err := env.db.QueryRow(ctx,
			`SELECT COUNT(*) FROM gardens WHERE custom_domain = ? AND domain_verified_at IS NOT NULL`,
			sharedDomain,
		).Scan(&verifiedCount); err != nil {
			t.Fatalf("count verified custom_domain: %v", err)
		}
		if verifiedCount > 1 {
			t.Fatalf("expected at most 1 verified binding for %s, got %d", sharedDomain, verifiedCount)
		}

		// If garden A is published, its active_version must resolve to an existing release.
		var statusA, activeA string
		if err := env.db.QueryRow(ctx, `SELECT status, active_version FROM gardens WHERE id = ?`, resA.Garden.ID).Scan(&statusA, &activeA); err != nil {
			t.Fatalf("query garden A: %v", err)
		}
		if statusA == "published" {
			assertActiveReleaseLive(t, ctx, env.db, env.gardenSvc.blobs, slugA, resA.Garden.ID, "")
		}

		// Fail-closed checks on nonexistent user across all mutators.
		if _, err := env.gardenSvc.SwitchVersion(ctx, "usr_missing", slugA, "v-seed"); !errors.Is(err, ErrGardenNotFound) {
			t.Fatalf("missing user SwitchVersion err = %v, want ErrGardenNotFound", err)
		}
		if err := env.gardenSvc.Unpublish(ctx, "usr_missing", slugA); !errors.Is(err, ErrGardenNotFound) {
			t.Fatalf("missing user Unpublish err = %v, want ErrGardenNotFound", err)
		}
		if _, err := env.gardenSvc.BindCustomDomain(ctx, "usr_missing", config.PlanCompanionPro, slugA, "ghost.example.org"); !errors.Is(err, ErrGardenNotFound) {
			t.Fatalf("missing user BindCustomDomain err = %v, want ErrGardenNotFound", err)
		}
		if _, err := env.gardenSvc.VerifyCustomDomain(ctx, "usr_missing", slugA); !errors.Is(err, ErrGardenNotFound) {
			t.Fatalf("missing user VerifyCustomDomain err = %v, want ErrGardenNotFound", err)
		}
	})
}

func TestP1_1_PublishEvictionPreservesActiveReleaseOnRollbackAndRepublish(t *testing.T) {
	forEachGardenBackend(t, 10*1024*1024, 3, func(t *testing.T, env *gardenBackendEnv) {
		ctx := context.Background()
		baseTime := time.Date(2026, 12, 31, 2, 0, 0, 0, time.UTC)
		var clockStep atomic.Int64
		env.gardenSvc.now = func() time.Time {
			return baseTime.Add(time.Duration(clockStep.Add(1)) * time.Second)
		}

		suffix, err := randomHexID("")
		if err != nil {
			t.Fatalf("random suffix: %v", err)
		}
		reg, err := env.authSvc.Register(ctx, auth.RegisterRequest{
			Email:    fmt.Sprintf("evict-active-%s@example.test", suffix),
			Password: "strong-password-123",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		slug := "evict-act-" + suffix[:8]

		var gardenID string
		for i := 0; i < MaxReleasesPerGarden; i++ {
			res, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
				Version: fmt.Sprintf("r-%03d", i),
				Files: []PublishFile{{
					Path:          "index.html",
					ContentBase64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("<h1>r-%03d</h1>", i))),
				}},
			})
			if err != nil {
				t.Fatalf("seed r-%03d: %v", i, err)
			}
			gardenID = res.Garden.ID
		}

		// Switch active_version to the oldest release r-000.
		if _, err := env.gardenSvc.SwitchVersion(ctx, reg.User.ID, slug, "r-000"); err != nil {
			t.Fatalf("switch to oldest r-000: %v", err)
		}

		// 1. Republishing r-000 in place MUST NOT evict r-000 and must keep it active & live.
		if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "r-000",
			Files: []PublishFile{{
				Path:          "index.html",
				ContentBase64: base64.StdEncoding.EncodeToString([]byte("<h1>r-000-v2</h1>")),
			}},
		}); err != nil {
			t.Fatalf("republish active oldest r-000: %v", err)
		}
		assertActiveReleaseLive(t, ctx, env.db, env.gardenSvc.blobs, slug, gardenID, "")

		// 2. Failing over-quota publish MUST rollback cleanly and preserve active release r-000.
		used := totalUserGardenBilledBytes(t, ctx, env.db, reg.User.ID)
		q := env.gardenSvc.cfg.Quotas[config.PlanCompanionPro]
		q.StorageQuotaBytes = used
		env.gardenSvc.cfg.Quotas[config.PlanCompanionPro] = q

		if _, err := env.gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, slug, PublishRequest{
			Version: "r-over-quota",
			Files: []PublishFile{{
				Path:          "index.html",
				ContentBase64: base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("Q"), 2048)),
			}},
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("over-quota publish err = %v, want ErrStorageQuotaExceeded", err)
		}
		assertActiveReleaseLive(t, ctx, env.db, env.gardenSvc.blobs, slug, gardenID, "")
	})
}
