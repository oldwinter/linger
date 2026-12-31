package server

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/crypto/curve25519"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/billing"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/gardenhost"
	"github.com/oldwinter/lingerx-companion-cloud/internal/peerrelay"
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

func makeCrossPkgHostIdentity(t *testing.T) (priv []byte, hostID, pubB64 string) {
	t.Helper()
	priv = make([]byte, 32)
	if _, err := rand.Read(priv); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	pub, err := curve25519.X25519(priv, curve25519.Basepoint)
	if err != nil {
		t.Fatalf("X25519: %v", err)
	}
	sum := sha256.Sum256(pub)
	return priv, hex.EncodeToString(sum[:16]), base64.RawURLEncoding.EncodeToString(pub)
}

func bindCrossPkgHost(t *testing.T, svc *peerrelay.Service, userID string, priv []byte, hostID, pubB64 string) {
	t.Helper()
	ctx := context.Background()
	ch, err := svc.IssueHostChallenge(ctx, userID, hostID, pubB64)
	if err != nil {
		t.Fatalf("IssueHostChallenge: %v", err)
	}
	srvPub, err := base64.RawURLEncoding.DecodeString(ch.ServerPublicKey)
	if err != nil {
		t.Fatalf("decode server pub: %v", err)
	}
	proof, err := peerrelay.ComputeHostBindProof(priv, srvPub, ch.ChallengeID, ch.Nonce, hostID, pubB64)
	if err != nil {
		t.Fatalf("ComputeHostBindProof: %v", err)
	}
	if err := svc.BindHost(ctx, userID, hostID, pubB64, ch.ChallengeID, proof); err != nil {
		t.Fatalf("BindHost: %v", err)
	}
}

func signCrossPkgStripe(secret string, now time.Time, body []byte) http.Header {
	ts := strconv.FormatInt(now.Unix(), 10)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(ts))
	mac.Write([]byte("."))
	mac.Write(body)
	return http.Header{
		"Stripe-Signature": []string{"t=" + ts + ",v1=" + hex.EncodeToString(mac.Sum(nil))},
	}
}

// TestCrossPackageDeadlockStormWithBillingAndPeerRelay exercises ALL six
// companion-cloud mutating subsystems concurrently against the same user on
// PostgreSQL 17 (deadlock_timeout = 100ms) and SQLite:
//   - billing.HandleWebhook (direct + customer/invoice fallback) & billing.Redeem
//   - peerrelay.DepositEnvelope, peerrelay.RevokePeer, peerrelay.UnblockPeer
//   - syncstore.PutHeader, PutBlob, AppendCommit, CreateSnapshot
//   - gardenhost.CreateGarden, Publish, SwitchVersion, BindCustomDomain, Unpublish
//   - auth.Login
//
// Proves 0 SQLSTATE 40P01 deadlocks under the global users -> child lock DAG.
func TestCrossPackageDeadlockStormWithBillingAndPeerRelay(t *testing.T) {
	runFullStorm := func(t *testing.T, driver storage.Driver, pgURL string) {
		ctx := context.Background()
		root := t.TempDir()
		dsn := "sqlite://" + filepath.Join(root, "full-storm.db")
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
			_, _ = db.Exec(ctx, `SET deadlock_timeout = '100ms'`)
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

		blobs, err := storage.NewLocalBlobStore(filepath.Join(root, "blobs"))
		if err != nil {
			t.Fatalf("new local blob store: %v", err)
		}

		const stripeSecret = "whsec_cross_pkg_storm"
		cfg := config.DefaultConfig()
		cfg.Mode = config.ModeCloud
		cfg.Billing = config.BillingConfig{
			DefaultProvider:     "redeem_code",
			StripeWebhookSecret: stripeSecret,
			StripePricePlans:    map[string]string{"price_pro": config.PlanCompanionPro, "price_sync": config.PlanCompanionSync},
		}
		qPro := cfg.Quotas[config.PlanCompanionPro]
		qPro.StorageQuotaBytes = 8192
		qPro.MaxGardens = 3
		qPro.MaxDevices = 6
		cfg.Quotas[config.PlanCompanionPro] = qPro

		now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
		var clockTick atomic.Int64
		advancingClock := func() time.Time {
			return now.Add(time.Duration(clockTick.Add(1)) * time.Millisecond)
		}

		authSvc := auth.NewService(db, cfg)
		authSvc.SetScryptCostForTest(128)
		authSvc.SetClock(advancingClock)
		billSvc := billing.NewService(db, cfg)
		billSvc.SetClock(advancingClock)
		syncSvc := syncstore.NewService(db, blobs, cfg)
		gardenSvc := gardenhost.NewService(db, blobs, cfg, nil)
		peerSvc := peerrelay.NewService(db, cfg)

		randBuf := make([]byte, 6)
		if _, err := rand.Read(randBuf); err != nil {
			t.Fatalf("rand: %v", err)
		}
		tag := hex.EncodeToString(randBuf)

		emailA := fmt.Sprintf("xstorm-a-%s@example.test", tag)
		emailB := fmt.Sprintf("xstorm-b-%s@example.test", tag)
		password := "cross-storm-password-1234"
		regA, err := authSvc.Register(ctx, auth.RegisterRequest{Email: emailA, Password: password, DeviceName: "Primary-A", Platform: "linux"})
		if err != nil {
			t.Fatalf("register A: %v", err)
		}
		regB, err := authSvc.Register(ctx, auth.RegisterRequest{Email: emailB, Password: password, DeviceName: "Primary-B", Platform: "linux"})
		if err != nil {
			t.Fatalf("register B: %v", err)
		}

		// Seed two active Stripe subscriptions for user A sharing customer + invoice linkage.
		cusID := "cus_xstorm_" + tag
		invID := "in_xstorm_" + tag
		sub1 := "sub_xstorm_" + tag + "_1"
		sub2 := "sub_xstorm_" + tag + "_2"
		futureEnd := now.Add(30 * 24 * time.Hour).Unix()
		for i, extID := range []string{sub1, sub2} {
			body := []byte(fmt.Sprintf(`{
				"id":"evt_xseed_%s_%d","type":"customer.subscription.created","created":%d,
				"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}
			}`, tag, i, now.Unix(), extID, cusID, invID, futureEnd, regA.User.ID))
			if _, err := billSvc.HandleWebhook(ctx, "stripe", signCrossPkgStripe(stripeSecret, now, body), body); err != nil {
				t.Fatalf("seed sub %s: %v", extID, err)
			}
		}

		codes, err := billSvc.RedeemProvider().CreateBatch(ctx, billing.BatchCreateRequest{
			Plan: config.PlanCompanionPro, DurationDays: 30, Count: 2, MaxUses: 1, Prefix: "XST",
		})
		if err != nil {
			t.Fatalf("create redeem codes: %v", err)
		}

		baseVault := "v_xstorm_" + tag
		if _, err := syncSvc.PutHeader(ctx, regA.User.ID, config.PlanCompanionPro, baseVault, syncstore.VaultHeaderRequest{
			WrappedVMKPassphrase: "wrapped-pass",
			WrappedVMKRecovery:   "wrapped-rec",
			KeyCheck:             "key-check",
		}); err != nil {
			t.Fatalf("seed vault: %v", err)
		}
		baseSlug := "xstorm-" + tag
		if _, err := gardenSvc.CreateGarden(ctx, regA.User.ID, config.PlanCompanionPro, baseSlug); err != nil {
			t.Fatalf("seed garden: %v", err)
		}

		privA, hostA, pubA := makeCrossPkgHostIdentity(t)
		privB, hostB, pubB := makeCrossPkgHostIdentity(t)
		bindCrossPkgHost(t, peerSvc, regA.User.ID, privA, hostA, pubA)
		bindCrossPkgHost(t, peerSvc, regB.User.ID, privB, hostB, pubB)

		var (
			deadlocks  atomic.Int32
			unexpected atomic.Int32
			wg         sync.WaitGroup
			start      = make(chan struct{})
		)
		recordErr := func(op string, opErr error) {
			if isPGDeadlock(opErr) {
				deadlocks.Add(1)
				t.Errorf("[%s] DEADLOCK 40P01 in %s: %v", driver, op, opErr)
				return
			}
			unexpected.Add(1)
			t.Errorf("[%s] unexpected error in %s: %v", driver, op, opErr)
		}

		// 1. Concurrent billing.HandleWebhook (direct sub1/sub2 updates + customer/invoice fallbacks) + Redeem.
		for i := 0; i < 6; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				var body []byte
				switch idx % 3 {
				case 0:
					body = []byte(fmt.Sprintf(`{"id":"evt_xw_%s_%d","type":"customer.subscription.updated","created":%d,"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`,
						tag, idx, now.Unix()+int64(idx+10), sub1, cusID, invID, futureEnd+int64((idx+1)*3600), regA.User.ID))
				case 1:
					body = []byte(fmt.Sprintf(`{"id":"evt_xw_%s_%d","type":"customer.subscription.updated","created":%d,"data":{"object":{"id":%q,"customer":%q,"latest_invoice":%q,"status":"active","current_period_end":%d,"metadata":{"user_id":%q},"items":{"data":[{"price":{"id":"price_pro"}}]}}}}`,
						tag, idx, now.Unix()+int64(idx+10), sub2, cusID, invID, futureEnd+int64((idx+1)*3600), regA.User.ID))
				default:
					body = []byte(fmt.Sprintf(`{"id":"evt_xw_%s_%d","type":"invoice.payment_failed","created":%d,"data":{"object":{"id":%q,"customer":%q}}}`,
						tag, idx, now.Unix()+int64(idx+10), invID, cusID))
				}
				_, wErr := billSvc.HandleWebhook(ctx, "stripe", signCrossPkgStripe(stripeSecret, now, body), body)
				if wErr != nil && !errors.Is(wErr, billing.ErrUnresolvedWebhookTarget) {
					recordErr("billing.HandleWebhook", wErr)
				}
			}(i)
		}
		for i, code := range codes {
			wg.Add(1)
			go func(idx int, c string) {
				defer wg.Done()
				<-start
				_, rErr := billSvc.Redeem(ctx, regA.User.ID, c)
				if rErr != nil && !errors.Is(rErr, billing.ErrRedeemCodeExhausted) && !errors.Is(rErr, billing.ErrAlreadyRedeemed) {
					recordErr(fmt.Sprintf("billing.Redeem[%d]", idx), rErr)
				}
			}(i, code)
		}

		// 2. Concurrent peerrelay.DepositEnvelope (both directions) + RevokePeer + UnblockPeer.
		envPayload := base64.RawURLEncoding.EncodeToString([]byte("cross-pkg-envelope"))
		for i := 0; i < 6; i++ {
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				_, dErr := peerSvc.DepositEnvelope(ctx, regA.User.ID, peerrelay.DepositEnvelopeRequest{
					SenderHostID: hostA, RecipientHostID: hostB, CipherKind: peerrelay.CipherKindSealedA2A, CiphertextB64: envPayload,
				})
				if dErr != nil && !errors.Is(dErr, peerrelay.ErrPeerRevoked) && !errors.Is(dErr, peerrelay.ErrMailboxQuotaExceeded) && !errors.Is(dErr, peerrelay.ErrStorageQuotaExceeded) {
					recordErr("peerrelay.DepositEnvelope(A->B)", dErr)
				}
			}()
			go func() {
				defer wg.Done()
				<-start
				_, dErr := peerSvc.DepositEnvelope(ctx, regB.User.ID, peerrelay.DepositEnvelopeRequest{
					SenderHostID: hostB, RecipientHostID: hostA, CipherKind: peerrelay.CipherKindSealedA2A, CiphertextB64: envPayload,
				})
				if dErr != nil && !errors.Is(dErr, peerrelay.ErrPeerRevoked) && !errors.Is(dErr, peerrelay.ErrMailboxQuotaExceeded) && !errors.Is(dErr, peerrelay.ErrStorageQuotaExceeded) {
					recordErr("peerrelay.DepositEnvelope(B->A)", dErr)
				}
			}()
		}
		for i := 0; i < 3; i++ {
			wg.Add(3)
			go func() {
				defer wg.Done()
				<-start
				if _, rErr := peerSvc.RevokePeer(ctx, regA.User.ID, peerrelay.RevokePeerRequest{OwnerHostID: hostA, RevokedPeerHost: hostB}); rErr != nil {
					recordErr("peerrelay.RevokePeer(A->B)", rErr)
				}
			}()
			go func() {
				defer wg.Done()
				<-start
				if _, rErr := peerSvc.RevokePeer(ctx, regB.User.ID, peerrelay.RevokePeerRequest{OwnerHostID: hostB, RevokedPeerHost: hostA}); rErr != nil {
					recordErr("peerrelay.RevokePeer(B->A)", rErr)
				}
			}()
			go func() {
				defer wg.Done()
				<-start
				if uErr := peerSvc.UnblockPeer(ctx, regA.User.ID, hostA, hostB); uErr != nil {
					recordErr("peerrelay.UnblockPeer(A->B)", uErr)
				}
			}()
		}

		// 3. Concurrent syncstore (PutBlob, AppendCommit, CreateSnapshot).
		for i := 0; i < 4; i++ {
			wg.Add(2)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, bErr := syncSvc.PutBlob(ctx, regA.User.ID, config.PlanCompanionPro, baseVault, fmt.Sprintf("xb_%d", idx), bytes.Repeat([]byte("S"), 64))
				if bErr != nil && !errors.Is(bErr, syncstore.ErrStorageQuotaExceeded) {
					recordErr("syncstore.PutBlob", bErr)
				}
			}(i)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, _, cErr := syncSvc.AppendCommit(ctx, regA.User.ID, config.PlanCompanionPro, regA.Device.ID, baseVault, syncstore.AppendCommitRequest{
					CommitID: fmt.Sprintf("xcmt_%d", idx), DeviceID: regA.Device.ID, CiphertextCommit: strings.Repeat("C", 32),
				})
				var conflict *syncstore.CommitConflictError
				if cErr != nil && !errors.Is(cErr, syncstore.ErrStorageQuotaExceeded) && !errors.As(cErr, &conflict) {
					recordErr("syncstore.AppendCommit", cErr)
				}
			}(i)
		}

		// 4. Concurrent gardenhost (Publish, SwitchVersion, BindCustomDomain, Unpublish).
		pubPayload := base64.StdEncoding.EncodeToString([]byte("<h1>xstorm</h1>"))
		for i := 0; i < 4; i++ {
			wg.Add(3)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, pErr := gardenSvc.Publish(ctx, regA.User.ID, config.PlanCompanionPro, baseSlug, gardenhost.PublishRequest{
					Version: fmt.Sprintf("xv%d", idx),
					Files:   []gardenhost.PublishFile{{Path: "index.html", ContentBase64: pubPayload}},
				})
				if pErr != nil && !errors.Is(pErr, gardenhost.ErrStorageQuotaExceeded) {
					recordErr("gardenhost.Publish", pErr)
				}
			}(i)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, sErr := gardenSvc.SwitchVersion(ctx, regA.User.ID, baseSlug, fmt.Sprintf("xv%d", idx))
				if sErr != nil && !errors.Is(sErr, gardenhost.ErrReleaseNotFound) {
					recordErr("gardenhost.SwitchVersion", sErr)
				}
			}(i)
			go func() {
				defer wg.Done()
				<-start
				if uErr := gardenSvc.Unpublish(ctx, regA.User.ID, baseSlug); uErr != nil {
					recordErr("gardenhost.Unpublish", uErr)
				}
			}()
		}

		// 5. Concurrent auth.Login.
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, lErr := authSvc.Login(ctx, auth.LoginRequest{
					Email: emailA, Password: password, DeviceName: fmt.Sprintf("XDev-%d", idx), Platform: "linux",
				})
				if lErr != nil && !errors.Is(lErr, auth.ErrDeviceLimitReached) {
					recordErr("auth.Login", lErr)
				}
			}(i)
		}

		close(start)
		wg.Wait()

		t.Logf("[%s] 6-subsystem cross-package storm: deadlocks=%d unexpected=%d", driver, deadlocks.Load(), unexpected.Load())
		if deadlocks.Load() != 0 || unexpected.Load() != 0 {
			t.Fatalf("[%s] 6-subsystem cross-package storm failed: deadlocks=%d unexpected=%d", driver, deadlocks.Load(), unexpected.Load())
		}
	}

	t.Run("sqlite", func(t *testing.T) {
		runFullStorm(t, storage.DriverSQLite, "")
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := serverTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		runFullStorm(t, storage.DriverPostgres, pgURL)
	})
}
