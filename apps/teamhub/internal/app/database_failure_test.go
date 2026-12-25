package app

import (
	"bytes"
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
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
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
		req.Header.Set("Authorization", "Bearer "+a.cfg.TeamHubInternalToken)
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
	a.cfg.TeamHubInternalToken = "internal-service"
	a.agentRuntimeState = agentruntimestate.New(pool)
	const runtimeRoute = "/v0/agent-runtime/local-computer"
	engine.GET(runtimeRoute, a.requireAgentService(), func(c *gin.Context) {
		c.Set(contractParamsKey, teamhubinternal.GetAgentRuntimeLocalComputerParams{ComputerId: "computer"})
		a.getAgentRuntimeLocalComputer(c)
	})
	check(runtimeRoute, 503, "DATABASE_UNAVAILABLE")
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
	a.cfg.ArtifactStorageRoot += string(filepath.Separator)
	check(runtimeRoute, 503, "DATABASE_DISK_FULL")
	checkDatabaseDependentHandlers(t, a)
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
	if got := databaseFailureCode(fmt.Errorf("write: %w", pgconn.ErrConnClosed)); got != "DATABASE_UNAVAILABLE" {
		t.Fatalf("closed PostgreSQL connection: got %q", got)
	}
	if databaseFailureCode(syscall.ECONNREFUSED) != "" {
		t.Fatal("a non-database dial error must not be attributed to PostgreSQL")
	}
}

// Exercise handlers that reach PostgreSQL after authentication has passed.
func checkDatabaseDependentHandlers(t *testing.T, a *App) {
	t.Helper()
	a.accounts = account.NewLifecycle(a.pool)
	a.passwordHashes = account.NewHashLimiter(1, time.Second)
	a.voiceKeys = voicekey.New(store.New(a.pool), nil, voicekey.Config{Enabled: true, Box: testSecretBox(t)}, a.logger)
	objects, err := artifactstore.NewLocalStore(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	key := bytes.Repeat([]byte{1}, 32)
	a.documentPreviews = document.NewPreviewService(a.pool, objects, "", key, time.Minute)
	token, err := secretbox.Sign(key, "teamhub/document-preview/v1", map[string]any{
		"a": "account", "s": "session", "v": "version", "e": time.Now().Add(time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name               string
		handler            gin.HandlerFunc
		method, body, code string
	}{
		{"password", a.changePassword, http.MethodPost, `{"current_password":"previous","new_password":"replacement"}`, "DATABASE_DISK_FULL"},
		{"email", a.changeEmail, http.MethodPost, `{"current_password":"previous","new_email":"test@example.org"}`, "DATABASE_DISK_FULL"},
		{"voice keys", a.getVoiceProviderKeys, http.MethodGet, "", "DEPENDENCY_UNAVAILABLE"},
		{"preview", a.serveDocumentPreview, http.MethodGet, "", "DATABASE_DISK_FULL"},
		{"preview headers", a.headDocumentPreview, http.MethodHead, "", "DATABASE_DISK_FULL"},
	} {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(tc.method, "/", strings.NewReader(tc.body))
		c.Request.Header.Set("Content-Type", "application/json")
		c.Set("request_id", "request")
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{ID: "session", AccountID: "account"}})
		c.Params = gin.Params{{Key: "token", Value: token}, {Key: "previewPath", Value: "/index.html"}}
		tc.handler(c)
		if rec.Code != 503 || !strings.Contains(rec.Body.String(), tc.code) {
			t.Errorf("%s: got %d %s", tc.name, rec.Code, rec.Body.String())
		}
	}
}

func TestDatabaseFailureContracts(t *testing.T) {
	t.Parallel()
	var logs bytes.Buffer
	a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
	for _, tc := range []struct {
		name, code string
		handle     func(*gin.Context, error)
	}{
		{"public", "DATABASE_DISK_FULL", func(c *gin.Context, err error) { a.internalError(c, "query fixture", err) }},
		{"runtime", "DATABASE_DISK_FULL", func(c *gin.Context, err error) { a.writeAgentRuntimeStateError(c, "read computer", err) }},
		{"agent", "dependency_unavailable", func(c *gin.Context, err error) { a.writeAgentAuthError(c, "authorize agent", err) }},
		{"mcp", "dependency_unavailable", func(c *gin.Context, err error) { a.writeMcpContextServiceError(c, "resolve context", err) }},
		{"voice", "DEPENDENCY_UNAVAILABLE", func(c *gin.Context, err error) { a.internalVoiceRuntimeError(c, "claim voice", err) }},
	} {
		for _, state := range []string{"53100", "23505"} {
			logs.Reset()
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(http.MethodGet, "/", nil)
			c.Set("request_id", "request")
			tc.handle(c, fmt.Errorf("wrapped: %w", &pgconn.PgError{Code: state, Message: "private row value"}))
			if state == "23505" {
				if rec.Code != 500 {
					t.Errorf("%s: unrelated SQL error became %d", tc.name, rec.Code)
				}
				continue
			}
			if rec.Code != 503 || !strings.Contains(rec.Body.String(), `"code":"`+tc.code+`"`) {
				t.Errorf("%s: got %d %s", tc.name, rec.Code, rec.Body.String())
			}
			if strings.Contains(logs.String()+rec.Body.String(), "private row value") {
				t.Fatalf("%s: leaked database error", tc.name)
			}
			if tc.name == "public" {
				var event map[string]any
				if json.Unmarshal(logs.Bytes(), &event) != nil || event["level"] != "WARN" || event["action"] != "query fixture" || event["code"] != tc.code || event["request_id"] != "request" {
					t.Fatalf("missing structured warning: %s", logs.String())
				}
			}
		}
	}
}
