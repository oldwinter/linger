package app

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestDatabaseOutageAndRecovery(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		url = "postgres://test@127.0.0.1/test?sslmode=disable"
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	var restored atomic.Bool
	dial := cfg.ConnConfig.DialFunc
	cfg.ConnConfig.DialFunc = func(ctx context.Context, network, address string) (net.Conn, error) {
		if !restored.Load() {
			return nil, syscall.ECONNREFUSED
		}
		return dial(ctx, network, address)
	}
	pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	a := &App{pool: pool, logger: slog.New(slog.DiscardHandler), sessions: account.NewSessionsWithMaxLifetime(pool, 0)}
	a.cfg.CookieName = "session"
	a.cfg.DatabaseURL = "postgres://test@127.0.0.1/test?sslmode=disable"
	a.cfg.ArtifactStorageRoot = filepath.Join(root, "data", "artifacts")
	a.skillPackageAuditState.Store(skillPackageAuditReady)
	engine := gin.New()
	engine.Use(a.requestContext())
	engine.GET("/healthz", a.healthz)
	engine.GET("/readyz", a.readyz)
	engine.GET("/v0/me", a.requireSession(), func(c *gin.Context) { c.Status(http.StatusOK) })
	check := func(route string, status int, code string) {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, route, nil)
		req.AddCookie(&http.Cookie{Name: "session", Value: strings.Repeat("a", 64)})
		engine.ServeHTTP(rec, req)
		if rec.Code != status {
			t.Fatalf("%s: got %d, want %d", route, rec.Code, status)
		}
		if code == "" {
			return
		}
		var body httpapi.ErrorResponse
		if json.Unmarshal(rec.Body.Bytes(), &body) != nil || body.Error.Code != code ||
			body.Error.RequestId == "" || body.Error.RequestId != rec.Header().Get("X-Request-ID") ||
			strings.Contains(rec.Body.String(), root) {
			t.Fatalf("%s: unexpected error envelope %s", route, rec.Body.String())
		}
	}
	check("/v0/me", 503, "DATABASE_UNAVAILABLE")
	dir := filepath.Join(root, "native", "processes")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "postgres.disk-full"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		for _, route := range []string{"/healthz", "/readyz", "/v0/me"} {
			check(route, 503, "DATABASE_DISK_FULL")
		}
	}
	a.cfg.DatabaseURL = "postgres://test@remote.invalid/test"
	check("/v0/me", 503, "DATABASE_UNAVAILABLE")
	a.cfg.DatabaseURL = "postgres://test@127.0.0.1/test?sslmode=disable"
	// The isolated PostgreSQL harness also exercises a real pool reconnect.
	// A stale marker must not gate healthy requests.
	if os.Getenv("TEST_DATABASE_URL") != "" {
		restored.Store(true)
		check("/healthz", 200, "")
		check("/readyz", 200, "")
	}
}

func TestDatabaseFailureCode(t *testing.T) {
	t.Parallel()
	for state, want := range map[string]string{
		"53100": "DATABASE_DISK_FULL",
		"57P03": "DATABASE_UNAVAILABLE",
		"08006": "DATABASE_UNAVAILABLE",
		"23505": "",
		"42601": "",
	} {
		err := fmt.Errorf("query: %w", &pgconn.PgError{Code: state})
		if got := databaseFailureCode(err); got != want {
			t.Errorf("SQLSTATE %s: got %q, want %q", state, got, want)
		}
	}
	if databaseFailureCode(syscall.ECONNREFUSED) != "" {
		t.Fatal("a non-database dial error must not be attributed to PostgreSQL")
	}
}
