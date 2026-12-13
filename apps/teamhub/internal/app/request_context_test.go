package app

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestShouldLogHTTPRequest(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		path   string
		status int
		want   bool
	}{
		{name: "ordinary success", path: "/v0/account", status: 200, want: true},
		{name: "preview capability token", path: "/v0/document-previews/secret-token/index.html", status: 404, want: false},
		{name: "task claim empty", path: "/v0/task-execution-claims", status: 204, want: false},
		{name: "task claimed", path: "/v0/task-execution-claims", status: 200, want: true},
		{name: "task claim failure", path: "/v0/task-execution-claims", status: 503, want: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			if got := shouldLogHTTPRequest(test.path, test.status); got != test.want {
				t.Fatalf("shouldLogHTTPRequest(%q, %d) = %t, want %t", test.path, test.status, got, test.want)
			}
		})
	}
}

func TestHTTPRequestLogLevel(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name      string
		method    string
		path      string
		status    int
		duration  time.Duration
		wantLevel slog.Level
		wantOK    bool
	}{
		{
			name:      "fast 200 network-activity poll downgrades to debug",
			method:    http.MethodGet,
			path:      "/v0/local/network-activity",
			status:    http.StatusOK,
			duration:  2 * time.Millisecond,
			wantLevel: slog.LevelDebug,
			wantOK:    true,
		},
		{
			name:      "slow 200 network-activity poll stays info",
			method:    http.MethodGet,
			path:      "/v0/local/network-activity",
			status:    http.StatusOK,
			duration:  slowPollingRequestThreshold,
			wantLevel: slog.LevelInfo,
			wantOK:    true,
		},
		{
			name:      "error network-activity poll stays info",
			method:    http.MethodGet,
			path:      "/v0/local/network-activity",
			status:    http.StatusServiceUnavailable,
			duration:  1 * time.Millisecond,
			wantLevel: slog.LevelInfo,
			wantOK:    true,
		},
		{
			name:      "POST network-activity stays info",
			method:    http.MethodPost,
			path:      "/v0/local/network-activity",
			status:    http.StatusOK,
			duration:  1 * time.Millisecond,
			wantLevel: slog.LevelInfo,
			wantOK:    true,
		},
		{
			name:      "fast 200 tenant room-activity poll downgrades to debug",
			method:    http.MethodGet,
			path:      "/v0/tenants/tenant_1/room-activity",
			status:    http.StatusOK,
			duration:  5 * time.Millisecond,
			wantLevel: slog.LevelDebug,
			wantOK:    true,
		},
		{
			name:      "fast 200 tenant agent-availability poll downgrades to debug",
			method:    http.MethodGet,
			path:      "/v0/tenants/tenant_1/agent-availability",
			status:    http.StatusOK,
			duration:  5 * time.Millisecond,
			wantLevel: slog.LevelDebug,
			wantOK:    true,
		},
		{
			name:      "fast 200 tenant side-chats poll downgrades to debug",
			method:    http.MethodGet,
			path:      "/v0/tenants/tenant_1/side-chats",
			status:    http.StatusOK,
			duration:  5 * time.Millisecond,
			wantLevel: slog.LevelDebug,
			wantOK:    true,
		},
		{
			name:      "fast 200 tenant needs-you inbox poll downgrades to debug",
			method:    http.MethodGet,
			path:      "/v0/tenants/tenant_1/inbox/needs-you",
			status:    http.StatusOK,
			duration:  5 * time.Millisecond,
			wantLevel: slog.LevelDebug,
			wantOK:    true,
		},
		{
			name:      "tenant poll 401 stays info",
			method:    http.MethodGet,
			path:      "/v0/tenants/tenant_1/room-activity",
			status:    http.StatusUnauthorized,
			duration:  2 * time.Millisecond,
			wantLevel: slog.LevelInfo,
			wantOK:    true,
		},
		{
			name:      "empty tenant segment is not treated as poll path",
			method:    http.MethodGet,
			path:      "/v0/tenants//room-activity",
			status:    http.StatusOK,
			duration:  2 * time.Millisecond,
			wantLevel: slog.LevelInfo,
			wantOK:    true,
		},
		{
			name:      "ordinary route stays info",
			method:    http.MethodGet,
			path:      "/v0/account",
			status:    http.StatusOK,
			duration:  1 * time.Millisecond,
			wantLevel: slog.LevelInfo,
			wantOK:    true,
		},
		{
			name:      "document preview remains suppressed",
			method:    http.MethodGet,
			path:      "/v0/document-previews/secret-token/index.html",
			status:    http.StatusOK,
			duration:  1 * time.Millisecond,
			wantLevel: 0,
			wantOK:    false,
		},
		{
			name:      "empty task claim remains suppressed",
			method:    http.MethodPost,
			path:      "/v0/task-execution-claims",
			status:    http.StatusNoContent,
			duration:  1 * time.Millisecond,
			wantLevel: 0,
			wantOK:    false,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			gotLevel, gotOK := httpRequestLogLevel(test.method, test.path, test.status, test.duration)
			if gotOK != test.wantOK || gotLevel != test.wantLevel {
				t.Fatalf(
					"httpRequestLogLevel(%q, %q, %d, %s) = (%v, %t), want (%v, %t)",
					test.method, test.path, test.status, test.duration, gotLevel, gotOK, test.wantLevel, test.wantOK,
				)
			}
		})
	}
}

func TestRequestContextSuppressesFastPollAtInfoAndKeepsErrors(t *testing.T) {
	t.Parallel()

	var infoLogs bytes.Buffer
	infoApp := &App{logger: slog.New(slog.NewJSONHandler(&infoLogs, nil))}
	engine := gin.New()
	engine.Use(infoApp.requestContext())
	engine.GET("/v0/local/network-activity", func(c *gin.Context) {
		if c.Query("fail") == "1" {
			c.Status(http.StatusServiceUnavailable)
			return
		}
		c.Status(http.StatusOK)
	})
	engine.POST("/v0/local/network-activity", func(c *gin.Context) {
		c.Status(http.StatusOK)
	})

	// Healthy fast 200 GET poll produces zero INFO lines.
	engine.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/v0/local/network-activity", nil))
	if strings.TrimSpace(infoLogs.String()) != "" {
		t.Fatalf("expected fast 200 poll to stay silent at INFO level, got: %s", infoLogs.String())
	}

	// Non-2xx GET poll and POST write still log at INFO level.
	engine.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/v0/local/network-activity?fail=1", nil))
	engine.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/v0/local/network-activity", nil))
	lines := strings.Split(strings.TrimSpace(infoLogs.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 INFO lines (503 GET + 200 POST), got %d: %s", len(lines), infoLogs.String())
	}

	// Debug logger still captures healthy fast 200 GET polls.
	var debugLogs bytes.Buffer
	debugApp := &App{logger: slog.New(slog.NewJSONHandler(&debugLogs, &slog.HandlerOptions{Level: slog.LevelDebug}))}
	debugEngine := gin.New()
	debugEngine.Use(debugApp.requestContext())
	debugEngine.GET("/v0/local/network-activity", func(c *gin.Context) { c.Status(http.StatusOK) })
	debugEngine.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/v0/local/network-activity", nil))
	var entry map[string]any
	if err := json.Unmarshal(debugLogs.Bytes(), &entry); err != nil {
		t.Fatalf("expected debug JSON log entry, got %q (%v)", debugLogs.String(), err)
	}
	if entry["level"] != "DEBUG" || entry["path"] != "/v0/local/network-activity" {
		t.Fatalf("unexpected debug log entry: %v", entry)
	}
}
