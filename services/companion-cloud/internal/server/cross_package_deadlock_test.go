package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/gardenhost"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
	"github.com/oldwinter/lingerx-companion-cloud/internal/syncstore"
)

func serverTestPostgresURL() string {
	for _, envKey := range []string{"COMPANION_CLOUD_TEST_PG_URL", "TEST_POSTGRES_URL", "DATABASE_URL"} {
		v := strings.TrimSpace(os.Getenv(envKey))
		lower := strings.ToLower(v)
		if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
			return v
		}
	}
	return ""
}

func isPGDeadlock(err error) bool {
	if err == nil {
		return false
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "40P01" {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "deadlock")
}

func TestP1_3_MixedCrossPackageDeadlockStorm(t *testing.T) {
	runStorm := func(t *testing.T, driver storage.Driver, pgURL string) {
		ctx := context.Background()
		root := t.TempDir()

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

		if driver == storage.DriverPostgres {
			// Verify fast deadlock detection (100ms) is active on PostgreSQL.
			if _, err := db.Exec(ctx, `SET deadlock_timeout = '100ms'`); err != nil {
				t.Logf("note: session SET deadlock_timeout returned %v (container setting applies)", err)
			}
		}

		blobs, err := storage.NewLocalBlobStore(filepath.Join(root, "blobs"))
		if err != nil {
			t.Fatalf("new local blob store: %v", err)
		}

		const (
			// Each 200B single-file garden publish bills ~511B (content + manifest_json + 64B file metadata),
			// so 1100B allows strictly 2 garden publishes and still tightly bounds concurrent syncstore writers.
			storageQuota int64 = 1100
			maxGardens   int   = 2
			maxDevices   int   = 4
		)
		cfg := config.DefaultConfig()
		cfg.Mode = config.ModeCloud
		qPro := cfg.Quotas[config.PlanCompanionPro]
		qPro.StorageQuotaBytes = storageQuota
		qPro.MaxGardens = maxGardens
		qPro.MaxDevices = maxDevices
		cfg.Quotas[config.PlanCompanionPro] = qPro

		authSvc := auth.NewService(db, cfg)
		authSvc.SetScryptCostForTest(128)
		syncSvc := syncstore.NewService(db, blobs, cfg)
		gardenSvc := gardenhost.NewService(db, blobs, cfg, nil)

		// Warm connection pool on PostgreSQL for maximum true concurrency.
		if driver == storage.DriverPostgres {
			var warmWG sync.WaitGroup
			warmStart := make(chan struct{})
			for i := 0; i < 20; i++ {
				warmWG.Add(1)
				go func() {
					defer warmWG.Done()
					<-warmStart
					var one int
					_ = db.QueryRow(ctx, `SELECT 1`).Scan(&one)
				}()
			}
			close(warmStart)
			warmWG.Wait()
		}

		randBuf := make([]byte, 6)
		if _, err := rand.Read(randBuf); err != nil {
			t.Fatalf("rand: %v", err)
		}
		tag := hex.EncodeToString(randBuf)
		email := fmt.Sprintf("storm-%s@example.test", tag)
		password := "storm-password-1234"

		reg, err := authSvc.Register(ctx, auth.RegisterRequest{
			Email:      email,
			Password:   password,
			DeviceName: "Storm-Primary",
			Platform:   "linux",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		if _, err := db.Exec(ctx, `UPDATE users SET plan = ? WHERE id = ?`, config.PlanCompanionPro, reg.User.ID); err != nil {
			t.Fatalf("upgrade user to companion_pro: %v", err)
		}

		baseVault := "v_storm_" + tag
		if _, err := syncSvc.PutHeader(ctx, reg.User.ID, config.PlanCompanionPro, baseVault, syncstore.VaultHeaderRequest{
			WrappedVMKPassphrase: "wrapped-pass",
			WrappedVMKRecovery:   "wrapped-rec",
			KeyCheck:             "key-check",
		}); err != nil {
			t.Fatalf("seed base vault: %v", err)
		}
		baseSlug := "storm-" + tag
		if _, err := gardenSvc.CreateGarden(ctx, reg.User.ID, config.PlanCompanionPro, baseSlug); err != nil {
			t.Fatalf("seed base garden: %v", err)
		}

		var (
			deadlocks  atomic.Int32
			unexpected atomic.Int32
			headerOK   atomic.Int32
			blobOK     atomic.Int32
			commitOK   atomic.Int32
			snapOK     atomic.Int32
			gardenOK   atomic.Int32
			publishOK  atomic.Int32
			loginOK    atomic.Int32
			wg         sync.WaitGroup
			start      = make(chan struct{})
		)

		recordErr := func(op string, err error) {
			if isPGDeadlock(err) {
				deadlocks.Add(1)
				t.Errorf("DEADLOCK (40P01) in %s: %v", op, err)
				return
			}
			unexpected.Add(1)
			t.Errorf("unexpected error in %s: %v", op, err)
		}

		// 1. Concurrent syncstore.PutHeader (mix of new vaults & rotations on baseVault).
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				vid := baseVault
				req := syncstore.VaultHeaderRequest{
					HeaderVersion:        idx + 2,
					WrappedVMKPassphrase: "wrapped-pass",
					WrappedVMKRecovery:   "wrapped-rec",
					KeyCheck:             "key-check",
				}
				if idx%2 == 0 {
					vid = fmt.Sprintf("%s_new_%d", baseVault, idx)
					req.WrappedVMKPassphrase = strings.Repeat("H", 80)
				}
				_, err := syncSvc.PutHeader(ctx, reg.User.ID, config.PlanCompanionPro, vid, req)
				switch {
				case err == nil:
					headerOK.Add(1)
				case errors.Is(err, syncstore.ErrStorageQuotaExceeded), errors.Is(err, syncstore.ErrVaultLimitReached):
				default:
					recordErr("PutHeader", err)
				}
			}(i)
		}

		// 2. Concurrent syncstore.PutBlob.
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := syncSvc.PutBlob(ctx, reg.User.ID, config.PlanCompanionPro, baseVault, fmt.Sprintf("storm_blob_%d", idx), bytes.Repeat([]byte("B"), 90))
				switch {
				case err == nil:
					blobOK.Add(1)
				case errors.Is(err, syncstore.ErrStorageQuotaExceeded):
				default:
					recordErr("PutBlob", err)
				}
			}(i)
		}

		// 3. Concurrent syncstore.AppendCommit (with and without snapshot_meta).
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				var meta json.RawMessage
				if idx%2 == 0 {
					meta = json.RawMessage(`{"kind":"storm"}`)
				}
				_, _, err := syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanCompanionPro, reg.Device.ID, baseVault, syncstore.AppendCommitRequest{
					ExpectedParentCommitID: "",
					CommitID:               fmt.Sprintf("storm_cmt_%d", idx),
					DeviceID:               reg.Device.ID,
					CiphertextCommit:       strings.Repeat("C", 40),
					SnapshotMeta:           meta,
				})
				var conflict *syncstore.CommitConflictError
				switch {
				case err == nil:
					commitOK.Add(1)
				case errors.Is(err, syncstore.ErrStorageQuotaExceeded), errors.As(err, &conflict):
				default:
					recordErr("AppendCommit", err)
				}
			}(i)
		}

		// 4. Concurrent syncstore.CreateSnapshot.
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanCompanionPro, baseVault, syncstore.CreateSnapshotRequest{
					ServerSeq:          int64(idx + 1),
					CommitID:           fmt.Sprintf("storm_snap_%d", idx),
					ManifestCiphertext: strings.Repeat("S", 80),
				})
				switch {
				case err == nil:
					snapOK.Add(1)
				case errors.Is(err, syncstore.ErrStorageQuotaExceeded):
				default:
					recordErr("CreateSnapshot", err)
				}
			}(i)
		}

		// 5. Concurrent gardenhost.CreateGarden (1 already seeded; MaxGardens=2 -> strictly 1 more allowed).
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := gardenSvc.CreateGarden(ctx, reg.User.ID, config.PlanCompanionPro, fmt.Sprintf("%s-g%d", baseSlug, idx))
				switch {
				case err == nil:
					gardenOK.Add(1)
				case errors.Is(err, gardenhost.ErrPlanUpgradeRequired):
				default:
					recordErr("CreateGarden", err)
				}
			}(i)
		}

		// 6. Concurrent gardenhost.Publish (200B content / ~511B billed against 1100B quota -> strictly <= 2 succeed).
		pubPayload := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("P"), 200))
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := gardenSvc.Publish(ctx, reg.User.ID, config.PlanCompanionPro, baseSlug, gardenhost.PublishRequest{
					Version: fmt.Sprintf("v%d", idx),
					Files:   []gardenhost.PublishFile{{Path: "index.html", ContentBase64: pubPayload}},
				})
				switch {
				case err == nil:
					publishOK.Add(1)
				case errors.Is(err, gardenhost.ErrStorageQuotaExceeded):
				default:
					recordErr("Publish", err)
				}
			}(i)
		}

		// 7. Concurrent gardenhost.SwitchVersion, BindCustomDomain, and Unpublish on baseSlug
		// to prove 0 deadlocks across all gardenhost mutators under the global users -> gardens order.
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := gardenSvc.SwitchVersion(ctx, reg.User.ID, baseSlug, fmt.Sprintf("v%d", idx))
				switch {
				case err == nil, errors.Is(err, gardenhost.ErrReleaseNotFound):
				default:
					recordErr("SwitchVersion", err)
				}
			}(i)
		}
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := gardenSvc.BindCustomDomain(ctx, reg.User.ID, config.PlanCompanionPro, baseSlug, fmt.Sprintf("storm-%d-%s.example.org", idx, tag))
				switch {
				case err == nil, errors.Is(err, gardenhost.ErrDomainTaken):
				default:
					recordErr("BindCustomDomain", err)
				}
			}(i)
		}
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				if err := gardenSvc.Unpublish(ctx, reg.User.ID, baseSlug); err != nil {
					recordErr("Unpublish", err)
				}
			}()
		}

		// 8. Concurrent auth.Login (1 active device seeded; MaxDevices=4 -> strictly 3 more allowed).
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := authSvc.Login(ctx, auth.LoginRequest{
					Email:      email,
					Password:   password,
					DeviceName: fmt.Sprintf("Storm-Dev-%d", idx),
					Platform:   "linux",
				})
				switch {
				case err == nil:
					loginOK.Add(1)
				case errors.Is(err, auth.ErrDeviceLimitReached):
				default:
					recordErr("Login", err)
				}
			}(i)
		}

		close(start)
		wg.Wait()

		if deadlocks.Load() != 0 || unexpected.Load() != 0 {
			t.Fatalf("storm errors: deadlocks=%d unexpected=%d", deadlocks.Load(), unexpected.Load())
		}

		// Verify strict quota & cap invariants across EVERY subsystem.
		vaultExpr := `SELECT COALESCE(SUM(
			LENGTH(CAST(kdf_params_json AS BLOB)) +
			LENGTH(CAST(wrapped_vmk_passphrase AS BLOB)) +
			LENGTH(CAST(wrapped_vmk_recovery AS BLOB)) +
			LENGTH(CAST(key_check AS BLOB))
		), 0) FROM sync_vaults WHERE user_id = ?`
		blobExpr := `SELECT COALESCE(SUM(
			size_bytes +
			LENGTH(CAST(vault_id AS BLOB)) +
			LENGTH(CAST(blob_id AS BLOB)) +
			LENGTH(CAST(storage_key AS BLOB))
		), 0) FROM sync_blobs WHERE user_id = ?`
		gardenBilledExpr := `SELECT COALESCE(SUM(
			r.total_bytes +
			LENGTH(CAST(r.manifest_json AS BLOB)) +
			CAST(r.file_count AS BIGINT) * 64
		), 0)
		 FROM garden_releases r
		 JOIN gardens g ON g.id = r.garden_id
		 WHERE g.user_id = ?`
		if driver == storage.DriverPostgres {
			vaultExpr = `SELECT COALESCE(SUM(
				OCTET_LENGTH(kdf_params_json) +
				OCTET_LENGTH(wrapped_vmk_passphrase) +
				OCTET_LENGTH(wrapped_vmk_recovery) +
				OCTET_LENGTH(key_check)
			), 0) FROM sync_vaults WHERE user_id = ?`
			blobExpr = `SELECT COALESCE(SUM(
				size_bytes +
				OCTET_LENGTH(vault_id) +
				OCTET_LENGTH(blob_id) +
				OCTET_LENGTH(storage_key)
			), 0) FROM sync_blobs WHERE user_id = ?`
			gardenBilledExpr = `SELECT COALESCE(SUM(
				r.total_bytes +
				OCTET_LENGTH(r.manifest_json) +
				CAST(r.file_count AS BIGINT) * 64
			), 0)
			 FROM garden_releases r
			 JOIN gardens g ON g.id = r.garden_id
			 WHERE g.user_id = ?`
		}
		var vaultBytes, blobBytes, commitBytes, snapBytes int64
		if err := db.QueryRow(ctx, vaultExpr, reg.User.ID).Scan(&vaultBytes); err != nil {
			t.Fatalf("sum sync_vaults: %v", err)
		}
		if err := db.QueryRow(ctx, blobExpr, reg.User.ID).Scan(&blobBytes); err != nil {
			t.Fatalf("sum sync_blobs: %v", err)
		}
		if err := db.QueryRow(ctx,
			`SELECT COALESCE(SUM(c.size_bytes), 0)
			 FROM sync_commits c
			 JOIN sync_vaults v ON v.vault_id = c.vault_id
			 WHERE v.user_id = ?`, reg.User.ID,
		).Scan(&commitBytes); err != nil {
			t.Fatalf("sum sync_commits: %v", err)
		}
		if err := db.QueryRow(ctx, `SELECT COALESCE(SUM(size_bytes), 0) FROM sync_snapshots WHERE user_id = ?`, reg.User.ID).Scan(&snapBytes); err != nil {
			t.Fatalf("sum sync_snapshots: %v", err)
		}
		syncUsed := vaultBytes + blobBytes + commitBytes + snapBytes
		if syncUsed > storageQuota {
			t.Fatalf("sync storage exceeded quota: used=%d > %d (vault=%d blob=%d commit=%d snap=%d)",
				syncUsed, storageQuota, vaultBytes, blobBytes, commitBytes, snapBytes)
		}

		var gardenBytes, gardenBilledBytes int64
		if err := db.QueryRow(ctx,
			`SELECT COALESCE(SUM(r.total_bytes), 0)
			 FROM garden_releases r
			 JOIN gardens g ON g.id = r.garden_id
			 WHERE g.user_id = ?`, reg.User.ID,
		).Scan(&gardenBytes); err != nil {
			t.Fatalf("sum garden_releases: %v", err)
		}
		if err := db.QueryRow(ctx, gardenBilledExpr, reg.User.ID).Scan(&gardenBilledBytes); err != nil {
			t.Fatalf("sum garden_releases billed: %v", err)
		}
		if gardenBilledBytes > storageQuota {
			t.Fatalf("garden billed storage exceeded quota: used=%d > %d (content=%d)", gardenBilledBytes, storageQuota, gardenBytes)
		}

		var gardenCount, activeDevices int
		if err := db.QueryRow(ctx, `SELECT COUNT(*) FROM gardens WHERE user_id = ? AND status != 'deleted'`, reg.User.ID).Scan(&gardenCount); err != nil {
			t.Fatalf("count gardens: %v", err)
		}
		if gardenCount != maxGardens || gardenOK.Load() != 1 {
			t.Fatalf("gardens count=%d (newOK=%d), want %d (newOK=1)", gardenCount, gardenOK.Load(), maxGardens)
		}

		if err := db.QueryRow(ctx, `SELECT COUNT(*) FROM devices WHERE user_id = ? AND revoked_at IS NULL`, reg.User.ID).Scan(&activeDevices); err != nil {
			t.Fatalf("count devices: %v", err)
		}
		if activeDevices != maxDevices || loginOK.Load() != int32(maxDevices-1) {
			t.Fatalf("active devices=%d (loginOK=%d), want %d (loginOK=%d)", activeDevices, loginOK.Load(), maxDevices, maxDevices-1)
		}

		if publishOK.Load() != 2 || gardenBytes != 400 {
			t.Fatalf("garden publishes=%d bytes=%d, want 2 / 400", publishOK.Load(), gardenBytes)
		}
		var baseStatus, baseActive string
		if err := db.QueryRow(ctx, `SELECT status, active_version FROM gardens WHERE slug = ?`, baseSlug).Scan(&baseStatus, &baseActive); err != nil {
			t.Fatalf("query base garden state: %v", err)
		}
		if baseStatus == "published" {
			var relExists int
			if err := db.QueryRow(ctx,
				`SELECT COUNT(*) FROM garden_releases r JOIN gardens g ON g.id = r.garden_id WHERE g.slug = ? AND r.version = ?`,
				baseSlug, baseActive,
			).Scan(&relExists); err != nil {
				t.Fatalf("verify base active_version exists: %v", err)
			}
			if relExists != 1 {
				t.Fatalf("base garden has dangling active_version=%q", baseActive)
			}
		}
		if headerOK.Load() == 0 || (blobOK.Load()+commitOK.Load()+snapOK.Load()) == 0 {
			t.Fatalf("expected concurrent syncstore progress: headerOK=%d blobOK=%d commitOK=%d snapOK=%d",
				headerOK.Load(), blobOK.Load(), commitOK.Load(), snapOK.Load())
		}
	}

	t.Run("sqlite", func(t *testing.T) {
		runStorm(t, storage.DriverSQLite, "")
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := serverTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		runStorm(t, storage.DriverPostgres, pgURL)
	})
}
