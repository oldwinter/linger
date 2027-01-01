package app

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type syntheticNetTimeoutError struct{ msg string }

func (e syntheticNetTimeoutError) Error() string   { return e.msg }
func (e syntheticNetTimeoutError) Timeout() bool   { return true }
func (e syntheticNetTimeoutError) Temporary() bool { return true }

var _ net.Error = syntheticNetTimeoutError{}

func TestExecuteAppToolRealHTTPClientAndDirectGoogleRPCTimeoutsEmitWarn(t *testing.T) {
	// Produce a real local http.Client.Timeout error from a real httptest.NewServer
	// through composio.Client.ExecuteTool to ensure wrapped typed timeouts reach App logging.
	release := make(chan struct{})
	slowServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(func() {
		close(release)
		slowServer.Close()
	})

	httpClient := slowServer.Client()
	httpClient.Timeout = 40 * time.Millisecond
	composioClient, err := composio.New(composio.Config{
		BaseURL:        slowServer.URL,
		APIKey:         "test-key",
		EnvironmentKey: "test",
		HTTPClient:     httpClient,
		RetryLimit:     -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	composioClient.SetConnectionAuthority(func(context.Context, string) (composio.ConnectionBinding, error) {
		return composio.ConnectionBinding{}, nil
	})
	_, realClientTimeoutErr := composioClient.ExecuteTool(t.Context(), "ca_1", "user_1", "GMAIL_FETCH_EMAILS", "20260911_00", map[string]any{})
	if realClientTimeoutErr == nil {
		t.Fatal("expected real http.Client timeout error from composioClient.ExecuteTool")
	}

	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
		wantStage  string
	}{
		{
			name: "GMAIL_FETCH_EMAILS real HTTP client timeout logs WARN timeout=true on 409",
			err: errors.Join(&agentconnectedapps.Error{
				Code:            "tool_execution_failed",
				Message:         "The connected app tool result is uncertain and must not be retried automatically",
				Stage:           "execute_tool",
				ConnectionCount: 1,
				AppCount:        1,
			}, realClientTimeoutErr),
			wantStatus: http.StatusConflict,
			wantCode:   "tool_execution_failed",
			wantStage:  "execute_tool",
		},
		{
			name: "GMAIL_FETCH_EMAILS directgoogle.ErrRPCTimeout logs WARN timeout=true on 409",
			err: errors.Join(&agentconnectedapps.Error{
				Code:            "tool_execution_failed",
				Message:         "The connected app tool result is uncertain and must not be retried automatically",
				Stage:           "execute_tool",
				ConnectionCount: 1,
				AppCount:        1,
			}, directgoogle.ErrRPCTimeout),
			wantStatus: http.StatusConflict,
			wantCode:   "tool_execution_failed",
			wantStage:  "execute_tool",
		},
		{
			name: "GMAIL_SEND_DRAFT real HTTP client timeout logs WARN timeout=true on 503",
			err: errors.Join(&agentconnectedapps.Error{
				Code:            "provider_unavailable",
				Message:         "The connected app provider is unavailable",
				Retryable:       true,
				Stage:           "read_draft",
				ConnectionCount: 1,
				AppCount:        1,
			}, realClientTimeoutErr),
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "provider_unavailable",
			wantStage:  "read_draft",
		},
		{
			name: "GMAIL_SEND_DRAFT directgoogle.ErrRPCTimeout logs WARN timeout=true on 503",
			err: errors.Join(&agentconnectedapps.Error{
				Code:            "provider_unavailable",
				Message:         "The connected app provider is unavailable",
				Retryable:       true,
				Stage:           "read_draft",
				ConnectionCount: 1,
				AppCount:        1,
			}, directgoogle.ErrRPCTimeout),
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "provider_unavailable",
			wantStage:  "read_draft",
		},
		{
			name: "pure net.Error timeout logs WARN timeout=true without leaking text",
			err: errors.Join(&agentconnectedapps.Error{
				Code:            "tool_execution_failed",
				Message:         "The connected app tool result is uncertain and must not be retried automatically",
				Stage:           "execute_tool",
				ConnectionCount: 1,
				AppCount:        1,
			}, syntheticNetTimeoutError{msg: "dial secret-net-host-1122: i/o timeout"}),
			wantStatus: http.StatusConflict,
			wantCode:   "tool_execution_failed",
			wantStage:  "execute_tool",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var logBuf bytes.Buffer
			application := &App{logger: slog.New(slog.NewJSONHandler(&logBuf, nil))}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "req_r4_timeout")

			application.writeAgentConnectedAppsErrorWithDuration(c, "execute_app_tool", tc.err, 51*time.Millisecond)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d body=%s want %d", rec.Code, rec.Body.String(), tc.wantStatus)
			}
			rawLogs := logBuf.String()
			if strings.Contains(rawLogs, slowServer.URL) || strings.Contains(rawLogs, "secret-net-host-1122") {
				t.Fatalf("WARN log leaked raw transport details: %s", rawLogs)
			}
			warn := findWarnEntry(parseJSONLogEntries(t, rawLogs))
			if warn == nil {
				t.Fatalf("expected structured WARN entry, got %q", rawLogs)
			}
			if warn["operation"] != "execute_app_tool" ||
				warn["status"] != float64(tc.wantStatus) ||
				warn["error_code"] != tc.wantCode ||
				warn["error_kind"] != "deadline_exceeded" ||
				warn["stage"] != tc.wantStage ||
				warn["timeout"] != true ||
				warn["duration_ms"] != float64(51) {
				t.Fatalf("unexpected WARN entry: %+v", warn)
			}
		})
	}
}

func TestProviderKeyCardAuthAndCreateFailuresEmitSanitizedWarn(t *testing.T) {
	fixedNow := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)

	t.Run("card-auth-pg returns 503 and emits sanitized WARN with connector_card_authorize stage", func(t *testing.T) {
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
		const secretPG = "pg-card-auth-secret-1111"
		const secretQuery = "find secret-payroll-card-auth-pg"
		fixture.app.agentAuth = delayedConnectorAuthorizer{
			delay: 15 * time.Millisecond,
			err:   fmt.Errorf("connect: %w", &pgconn.PgError{Code: "08006", Message: secretPG}),
		}

		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   secretQuery,
			"app_key": "slack",
		})
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status=%d body=%s want 503", rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable)

		rawLogs := logBuf.String()
		for _, forbidden := range []string{secretPG, secretQuery, fixture.token, "Bearer"} {
			if strings.Contains(rawLogs, forbidden) || strings.Contains(rec.Body.String(), forbidden) {
				t.Fatalf("leaked %q in logs=%s body=%s", forbidden, rawLogs, rec.Body.String())
			}
		}
		warn := findWarnEntry(parseJSONLogEntries(t, rawLogs))
		if warn == nil {
			t.Fatalf("expected structured WARN for card-auth-pg, got %q", rawLogs)
		}
		durMs, ok := warn["duration_ms"].(float64)
		if !ok || durMs < 10 {
			t.Fatalf("expected duration_ms >= 10, got %+v", warn)
		}
		if warn["operation"] != "search_app_tools" ||
			warn["status"] != float64(http.StatusServiceUnavailable) ||
			warn["error_code"] != string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable) ||
			warn["stage"] != "connector_card_authorize" ||
			warn["timeout"] != false {
			t.Fatalf("unexpected card-auth-pg WARN entry: %+v", warn)
		}
	})

	t.Run("card-auth-deadline returns 500 and emits sanitized WARN with connector_card_authorize stage", func(t *testing.T) {
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
		const secretDetail = "secret-card-auth-deadline-2222"
		const secretQuery = "find secret-query-card-auth-deadline"
		fixture.app.agentAuth = delayedConnectorAuthorizer{
			delay: 15 * time.Millisecond,
			err:   fmt.Errorf("auth %s: %w", secretDetail, context.DeadlineExceeded),
		}

		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   secretQuery,
			"app_key": "slack",
		})
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("status=%d body=%s want 500", rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeInternalError)

		rawLogs := logBuf.String()
		for _, forbidden := range []string{secretDetail, secretQuery, fixture.token, "Bearer"} {
			if strings.Contains(rawLogs, forbidden) || strings.Contains(rec.Body.String(), forbidden) {
				t.Fatalf("leaked %q in logs=%s body=%s", forbidden, rawLogs, rec.Body.String())
			}
		}
		warn := findWarnEntry(parseJSONLogEntries(t, rawLogs))
		if warn == nil {
			t.Fatalf("expected structured WARN for card-auth-deadline, got %q", rawLogs)
		}
		durMs, ok := warn["duration_ms"].(float64)
		if !ok || durMs < 10 {
			t.Fatalf("expected duration_ms >= 10, got %+v", warn)
		}
		if warn["operation"] != "search_app_tools" ||
			warn["status"] != float64(http.StatusInternalServerError) ||
			warn["error_code"] != string(teamhubagentapi.AgentApiErrorCodeInternalError) ||
			warn["error_kind"] != "deadline_exceeded" ||
			warn["stage"] != "connector_card_authorize" ||
			warn["timeout"] != true {
			t.Fatalf("unexpected card-auth-deadline WARN entry: %+v", warn)
		}
	})

	t.Run("card-create-deadline returns 503 and emits sanitized WARN with connector_card_create stage", func(t *testing.T) {
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
		const secretCreate = "secret-card-create-3333"
		const secretQuery = "find secret-query-card-create"
		fixture.app.connectorCreateDecision = func(_ context.Context, _, _, _ string, _ []byte, _ typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			time.Sleep(15 * time.Millisecond)
			return typedcard.CreateResult{}, fmt.Errorf("insert %s: %w", secretCreate, context.DeadlineExceeded)
		}

		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   secretQuery,
			"app_key": "slack",
		})
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status=%d body=%s want 503", rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable)

		rawLogs := logBuf.String()
		for _, forbidden := range []string{secretCreate, secretQuery, fixture.token, "Bearer"} {
			if strings.Contains(rawLogs, forbidden) || strings.Contains(rec.Body.String(), forbidden) {
				t.Fatalf("leaked %q in logs=%s body=%s", forbidden, rawLogs, rec.Body.String())
			}
		}
		warn := findWarnEntry(parseJSONLogEntries(t, rawLogs))
		if warn == nil {
			t.Fatalf("expected structured WARN for card-create-deadline, got %q", rawLogs)
		}
		durMs, ok := warn["duration_ms"].(float64)
		if !ok || durMs < 10 {
			t.Fatalf("expected duration_ms >= 10, got %+v", warn)
		}
		if warn["operation"] != "search_app_tools" ||
			warn["status"] != float64(http.StatusServiceUnavailable) ||
			warn["error_code"] != string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable) ||
			warn["error_kind"] != "deadline_exceeded" ||
			warn["stage"] != "connector_card_create" ||
			warn["timeout"] != true {
			t.Fatalf("unexpected card-create-deadline WARN entry: %+v", warn)
		}
	})

	t.Run("inactive-google-card-create returns 503 and emits sanitized WARN with connector_card_create stage", func(t *testing.T) {
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
		const secretPG = "pg-inactive-google-card-4444"
		const secretQuery = "find secret-gmail-inactive-query"
		fixture.app.connectorCreateDecision = func(_ context.Context, _, _, _ string, _ []byte, _ typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			time.Sleep(15 * time.Millisecond)
			return typedcard.CreateResult{}, &pgconn.PgError{Code: "08006", Message: secretPG}
		}

		// Direct Google is unconfigured/inactive in this fixture, so app_key="gmail"
		// falls through to requestProviderKey and hits connectorCreateDecision.
		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   secretQuery,
			"app_key": "gmail",
		})
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status=%d body=%s want 503", rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable)

		rawLogs := logBuf.String()
		for _, forbidden := range []string{secretPG, secretQuery, fixture.token, "Bearer"} {
			if strings.Contains(rawLogs, forbidden) || strings.Contains(rec.Body.String(), forbidden) {
				t.Fatalf("leaked %q in logs=%s body=%s", forbidden, rawLogs, rec.Body.String())
			}
		}
		warn := findWarnEntry(parseJSONLogEntries(t, rawLogs))
		if warn == nil {
			t.Fatalf("expected structured WARN for inactive-google-card-create, got %q", rawLogs)
		}
		durMs, ok := warn["duration_ms"].(float64)
		if !ok || durMs < 10 {
			t.Fatalf("expected duration_ms >= 10, got %+v", warn)
		}
		if warn["operation"] != "search_app_tools" ||
			warn["status"] != float64(http.StatusServiceUnavailable) ||
			warn["error_code"] != string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable) ||
			warn["stage"] != "connector_card_create" ||
			warn["timeout"] != false {
			t.Fatalf("unexpected inactive-google-card-create WARN entry: %+v", warn)
		}
	})
}

func TestCanvasReadAndConnectorEndpointsEmitExplicitStages(t *testing.T) {
	t.Run("canvas read 503 emits sanitized WARN with canvas_read stage", func(t *testing.T) {
		var logBuf bytes.Buffer
		application := &App{logger: slog.New(slog.NewJSONHandler(&logBuf, nil))}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_canvas_503")

		const secretPG = "pg-canvas-read-secret-5555"
		err := fmt.Errorf("read %s: %w", secretPG, context.DeadlineExceeded)
		application.writeCanvasDraftDocumentError(c, err, 23*time.Millisecond)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status=%d body=%s want 503", rec.Code, rec.Body.String())
		}
		rawLogs := logBuf.String()
		if strings.Contains(rawLogs, secretPG) {
			t.Fatalf("canvas_read WARN leaked secret: %s", rawLogs)
		}
		warn := findWarnEntry(parseJSONLogEntries(t, rawLogs))
		if warn == nil {
			t.Fatalf("expected WARN entry for canvas read 503, got %q", rawLogs)
		}
		if warn["stage"] != "canvas_read" ||
			warn["status"] != float64(http.StatusServiceUnavailable) ||
			warn["error_code"] != string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable) ||
			warn["error_kind"] != "deadline_exceeded" ||
			warn["timeout"] != true ||
			warn["duration_ms"] != float64(23) {
			t.Fatalf("unexpected canvas_read WARN entry: %+v", warn)
		}
	})

	t.Run("tools/bind emits explicit tools_bind stage instead of unknown", func(t *testing.T) {
		fixedNow := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
		fixture.app.connectorBindTools = func(context.Context, string, agentconnectedapps.BindToolsInput) ([]agentconnectedapps.AppTool, error) {
			return nil, &agentconnectedapps.Error{
				Code:      "provider_unavailable",
				Message:   "Connected app tools are unavailable",
				Retryable: true,
			}
		}

		rec := fixture.post(t, "/api/agent/v1/apps/tools/bind", map[string]any{
			"connection_id": "conn_1",
			"tool_version":  "20260911_00",
			"tool_slugs":    []string{"GMAIL_FETCH_EMAILS"},
		})
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("tools/bind status=%d body=%s want 503", rec.Code, rec.Body.String())
		}
		warn := findWarnEntry(parseJSONLogEntries(t, logBuf.String()))
		if warn == nil {
			t.Fatalf("expected WARN entry for tools/bind 503, got %q", logBuf.String())
		}
		if warn["stage"] != "tools_bind" {
			t.Fatalf("tools/bind stage=%v want tools_bind (entry=%+v)", warn["stage"], warn)
		}
	})

	t.Run("files/upload-request emits explicit files_upload_request stage instead of unknown", func(t *testing.T) {
		fixedNow := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))

		rec := fixture.post(t, "/api/agent/v1/apps/files/upload-request", map[string]any{
			"connection_id": "conn_1",
			"tool_slug":     "GMAIL_CREATE_EMAIL_DRAFT",
			"tool_version":  "20260911_00",
			"filename":      "report.pdf",
			"mimetype":      "application/pdf",
			"md5":           "d41d8cd98f00b204e9800998ecf8427e",
		})
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("files/upload-request status=%d body=%s want 503", rec.Code, rec.Body.String())
		}
		warn := findWarnEntry(parseJSONLogEntries(t, logBuf.String()))
		if warn == nil {
			t.Fatalf("expected WARN entry for files/upload-request 503, got %q", logBuf.String())
		}
		if warn["stage"] != "files_upload_request" {
			t.Fatalf("files/upload-request stage=%v want files_upload_request (entry=%+v)", warn["stage"], warn)
		}
	})
}
