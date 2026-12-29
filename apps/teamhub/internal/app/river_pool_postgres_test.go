package app

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/migrations"
)

func createTempMigratedDBForPoolTest(t *testing.T, controlURL string) string {
	t.Helper()
	ctx := context.Background()
	controlCfg, err := pgx.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	controlDB := stdlib.OpenDB(*controlCfg)
	t.Cleanup(func() { _ = controlDB.Close() })

	tempDBName := fmt.Sprintf("river_pool_iso_%d", time.Now().UnixNano())
	if _, err := controlDB.ExecContext(ctx, "CREATE DATABASE "+pgx.Identifier{tempDBName}.Sanitize()); err != nil {
		t.Fatalf("create temp database %s: %v", tempDBName, err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = controlDB.ExecContext(cleanupCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{tempDBName}.Sanitize()+" WITH (FORCE)")
	})

	parsed, err := url.Parse(controlURL)
	if err != nil {
		t.Fatalf("parse control URL: %v", err)
	}
	parsed.Path = "/" + tempDBName
	tempURL := parsed.String()

	tempCfg, err := pgx.ParseConfig(tempURL)
	if err != nil {
		t.Fatalf("parse temp URL: %v", err)
	}
	tempDB := stdlib.OpenDB(*tempCfg)
	provider, err := goose.NewProvider(goose.DialectPostgres, tempDB, migrations.Files)
	if err != nil {
		_ = tempDB.Close()
		t.Fatalf("goose.NewProvider: %v", err)
	}
	if _, err := provider.Up(ctx); err != nil {
		_ = tempDB.Close()
		t.Fatalf("goose Up: %v", err)
	}
	if err := tempDB.Close(); err != nil {
		t.Fatalf("close migration db: %v", err)
	}
	return tempURL
}

// TestRiverDedicatedPoolSurvivesMainPoolSaturationAndClosesCleanly proves on
// real PostgreSQL 17 that:
//  1. StartWorkers allocates a dedicated River pool distinct from App.pool.
//  2. Completely saturating App.pool does NOT block River's pool, Elector
//     leadership table queries, or River job queries.
//  3. App.CloseContext closes both pools cleanly without leaking connections.
func TestRiverDedicatedPoolSurvivesMainPoolSaturationAndClosesCleanly(t *testing.T) {
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; skipping live PostgreSQL River pool isolation test")
	}

	tempURL := createTempMigratedDBForPoolTest(t, controlURL)
	parsed, err := url.Parse(tempURL)
	if err != nil {
		t.Fatalf("parse temp URL: %v", err)
	}
	q := parsed.Query()
	q.Set("pool_max_conns", "2")
	parsed.RawQuery = q.Encode()

	cfg := config.ForTest(func(c *config.Config) {
		c.DatabaseURL = parsed.String()
		c.ArtifactStorageRoot = t.TempDir()
		c.Jobs.RiverTestOnly = true
		c.Jobs.PollInterval = 100 * time.Millisecond
		c.Jobs.SoftStopTimeout = 3 * time.Second
	})

	application, err := New(t.Context(), cfg, Deps{})
	if err != nil {
		t.Fatalf("app.New: %v", err)
	}
	closed := false
	t.Cleanup(func() {
		if !closed {
			application.Close()
		}
	})

	if err := application.StartWorkers(
		t.Context(),
		SkillInstall,
		SkillPackageProbe,
		MobileGateway,
		ExternalChannelTunnel,
		PresentationLoop,
		VoiceJobs,
		PersonalWikiJobs,
		PersonalInsightJobs,
		PersonalProfileJobs,
		ReminderJobs,
		RoomDocumentJobs,
		DocumentCommentSweep,
		AgentCredentialSweep,
	); err != nil {
		t.Fatalf("StartWorkers: %v", err)
	}

	if application.riverPool == nil {
		t.Fatal("expected dedicated riverPool to be initialized when JobQueue starts")
	}
	if application.riverPool == application.pool {
		t.Fatal("riverPool must be a distinct *pgxpool.Pool from App.pool")
	}
	if application.pool.Config().MaxConns != 2 {
		t.Fatalf("main pool MaxConns = %d, want 2", application.pool.Config().MaxConns)
	}
	if application.riverPool.Config().MaxConns != defaultRiverDatabaseMaxConnections {
		t.Fatalf("riverPool MaxConns = %d, want %d", application.riverPool.Config().MaxConns, defaultRiverDatabaseMaxConnections)
	}

	// Wait for River's Elector to elect a leader row using riverPool.
	deadline := time.Now().Add(10 * time.Second)
	elected := false
	for time.Now().Before(deadline) {
		var leaderCount int
		if err := application.riverPool.QueryRow(t.Context(), `SELECT count(*) FROM public.river_leader`).Scan(&leaderCount); err == nil && leaderCount > 0 {
			elected = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !elected {
		t.Fatal("River Elector failed to elect leader on dedicated riverPool")
	}

	// Saturate 100% of the main HTTP/Runner pool (both connections).
	held := make([]*pgxpool.Conn, 0, 2)
	for i := range 2 {
		conn, acquireErr := application.pool.Acquire(t.Context())
		if acquireErr != nil {
			t.Fatalf("acquire main pool conn %d: %v", i, acquireErr)
		}
		held = append(held, conn)
	}
	releaseHeld := func() {
		for _, conn := range held {
			conn.Release()
		}
		held = nil
	}
	defer releaseHeld()

	// Confirm the main pool is truly saturated (cannot acquire another connection).
	satCtx, satCancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	_, satErr := application.pool.Acquire(satCtx)
	satCancel()
	if satErr == nil {
		t.Fatal("expected main pool to be saturated while all MaxConns=2 are held")
	}

	// While main pool is 100% saturated, River's dedicated pool MUST remain
	// immediately responsive for Elector leadership heartbeats & job queries.
	riverCtx, riverCancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer riverCancel()
	var leaderName string
	if err := application.riverPool.QueryRow(riverCtx, `SELECT name FROM public.river_leader LIMIT 1`).Scan(&leaderName); err != nil {
		t.Fatalf("riverPool query blocked while main pool saturated: %v", err)
	}
	if leaderName != "default" {
		t.Fatalf("unexpected river_leader name %q", leaderName)
	}
	var availCount int
	if err := application.riverPool.QueryRow(riverCtx, `SELECT count(*) FROM public.river_job WHERE state = 'available'`).Scan(&availCount); err != nil {
		t.Fatalf("riverPool river_job query failed while main pool saturated: %v", err)
	}

	// Release main pool connections and verify CloseContext shuts down both pools cleanly.
	releaseHeld()
	closeCtx, closeCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer closeCancel()
	if err := application.CloseContext(closeCtx); err != nil {
		t.Fatalf("CloseContext: %v", err)
	}
	closed = true

	// Confirm both pools were closed (acquiring on either fails with closed pool error).
	if _, err := application.pool.Acquire(context.Background()); err == nil {
		t.Fatal("expected main pool to be closed after CloseContext")
	}
	application.workerStartMu.Lock()
	remainingRiverPool := application.riverPool
	application.workerStartMu.Unlock()
	if remainingRiverPool != nil {
		t.Fatal("expected a.riverPool to be cleared after CloseContext")
	}

	// Verify zero lingering connections to the temp database from App.
	checkPool, err := pgxpool.New(t.Context(), tempURL)
	if err != nil {
		t.Fatalf("open check pool: %v", err)
	}
	defer checkPool.Close()
	checkDeadline := time.Now().Add(5 * time.Second)
	for {
		var otherBackends int
		if err := checkPool.QueryRow(t.Context(), `
			SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND pid <> pg_backend_pid()
		`).Scan(&otherBackends); err != nil {
			t.Fatalf("check lingering backends: %v", err)
		}
		if otherBackends == 0 {
			break
		}
		if time.Now().After(checkDeadline) {
			t.Fatalf("CloseContext leaked %d database connections", otherBackends)
		}
		time.Sleep(50 * time.Millisecond)
	}
}
