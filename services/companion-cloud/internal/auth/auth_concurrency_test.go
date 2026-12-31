package auth

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func authTestPostgresURL() string {
	for _, envKey := range []string{"COMPANION_CLOUD_TEST_PG_URL", "TEST_POSTGRES_URL", "DATABASE_URL"} {
		v := strings.TrimSpace(os.Getenv(envKey))
		lower := strings.ToLower(v)
		if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
			return v
		}
	}
	return ""
}

func forEachAuthBackend(t *testing.T, maxDevices int, fn func(t *testing.T, svc *Service, db *storage.DB)) {
	t.Helper()
	run := func(t *testing.T, driver storage.Driver, pgURL string) {
		ctx := context.Background()
		dsn := "sqlite://" + filepath.Join(t.TempDir(), "companion.db")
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
		cfg := config.DefaultConfig()
		cfg.Mode = config.ModeCloud
		q := cfg.Quotas[config.PlanFree]
		q.MaxDevices = maxDevices
		cfg.Quotas[config.PlanFree] = q

		svc := NewService(db, cfg)
		svc.SetScryptCostForTest(128)
		fn(t, svc, db)
	}

	t.Run("sqlite", func(t *testing.T) {
		run(t, storage.DriverSQLite, "")
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := authTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		run(t, storage.DriverPostgres, pgURL)
	})
}

func warmAuthPool(ctx context.Context, db *storage.DB, conns int) {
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

func TestP1_3_LoginConcurrentMaxDevicesAndFailClosed(t *testing.T) {
	forEachAuthBackend(t, 2, func(t *testing.T, svc *Service, db *storage.DB) {
		ctx := context.Background()
		warmAuthPool(ctx, db, 16)

		suffix, err := randomID("")
		if err != nil {
			t.Fatalf("random suffix: %v", err)
		}
		email := fmt.Sprintf("login-race-%s@example.test", suffix)
		password := "correct-horse-battery"

		// Register creates 1 active device; MaxDevices=2 leaves strictly 1 slot.
		reg, err := svc.Register(ctx, RegisterRequest{
			Email:      email,
			Password:   password,
			DeviceName: "Device-0",
			Platform:   "darwin",
		})
		if err != nil {
			t.Fatalf("register: %v", err)
		}

		const workers = 8
		start := make(chan struct{})
		var (
			succeeded atomic.Int32
			limitErrs atomic.Int32
			wg        sync.WaitGroup
		)
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := svc.Login(ctx, LoginRequest{
					Email:      email,
					Password:   password,
					DeviceName: fmt.Sprintf("Device-%d", idx+1),
					Platform:   "linux",
				})
				switch {
				case err == nil:
					succeeded.Add(1)
				case errors.Is(err, ErrDeviceLimitReached):
					limitErrs.Add(1)
				default:
					t.Errorf("Login worker %d unexpected err: %v", idx, err)
				}
			}(i)
		}
		close(start)
		wg.Wait()

		var activeCount int
		if err := db.QueryRow(ctx,
			`SELECT COUNT(*) FROM devices WHERE user_id = ? AND revoked_at IS NULL`,
			reg.User.ID,
		).Scan(&activeCount); err != nil {
			t.Fatalf("count active devices: %v", err)
		}
		if succeeded.Load() != 1 || limitErrs.Load() != workers-1 || activeCount != 2 {
			t.Fatalf("Login MaxDevices=2 race: succeeded=%d limitErrs=%d activeCount=%d (want 1/%d/2)",
				succeeded.Load(), limitErrs.Load(), activeCount, workers-1)
		}

		// Suspended user fails closed inside Login.
		if _, err := db.Exec(ctx, `UPDATE users SET status = 'suspended' WHERE id = ?`, reg.User.ID); err != nil {
			t.Fatalf("suspend user: %v", err)
		}
		if _, err := svc.Login(ctx, LoginRequest{
			Email:    email,
			Password: password,
		}); !errors.Is(err, ErrInvalidCredentials) {
			t.Fatalf("suspended user Login err = %v, want ErrInvalidCredentials", err)
		}
	})
}
