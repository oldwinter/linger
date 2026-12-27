package app

import (
	"bytes"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestProviderKeyCardAuthNonTimeoutInternalErrorEmitsSanitizedWarn(t *testing.T) {
	fixedNow := time.Date(2026, 12, 27, 5, 0, 0, 0, time.UTC)

	cases := []struct {
		name          string
		path          string
		body          map[string]any
		wantOperation string
		wantStage     string
		secretErr     string
		secretQuery   string
	}{
		{
			name:          "search provider-key card auth non-timeout 500 emits WARN and ERROR without secrets",
			path:          "/api/agent/v1/apps/tools/search",
			body:          map[string]any{"query": "find secret-payroll-card-auth-500", "app_key": "slack"},
			wantOperation: "search_app_tools",
			wantStage:     "connector_card_authorize",
			secretErr:     "secret-card-auth-internal-9911",
			secretQuery:   "find secret-payroll-card-auth-500",
		},
		{
			name:          "resolve account provider-key card auth non-timeout 500 emits WARN and ERROR without secrets",
			path:          "/api/agent/v1/apps/account",
			body:          map[string]any{"app_key": "slack"},
			wantOperation: "resolve connector account",
			wantStage:     "connector_card_authorize",
			secretErr:     "secret-account-card-auth-9922",
			secretQuery:   "",
		},
		{
			name:          "direct google preauth non-timeout 500 emits WARN and ERROR without secrets",
			path:          "/api/agent/v1/apps/tools/search",
			body:          map[string]any{"query": "find secret-gmail-preauth-500", "app_key": "gmail"},
			wantOperation: "search_app_tools",
			wantStage:     "direct_google_preauth",
			secretErr:     "secret-preauth-internal-9933",
			secretQuery:   "find secret-gmail-preauth-500",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
			var logBuf bytes.Buffer
			fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
			fixture.app.agentAuth = delayedConnectorAuthorizer{
				delay: 15 * time.Millisecond,
				err:   errors.New("internal auth failure: " + tc.secretErr),
			}

			rec := fixture.post(t, tc.path, tc.body)
			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("status=%d body=%s want 500", rec.Code, rec.Body.String())
			}
			assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeInternalError)

			rawLogs := logBuf.String()
			forbidden := []string{tc.secretErr, fixture.token, "Bearer"}
			if tc.secretQuery != "" {
				forbidden = append(forbidden, tc.secretQuery)
			}
			for _, secret := range forbidden {
				if strings.Contains(rawLogs, secret) || strings.Contains(rec.Body.String(), secret) {
					t.Fatalf("leaked %q in logs=%s body=%s", secret, rawLogs, rec.Body.String())
				}
			}

			entries := parseJSONLogEntries(t, rawLogs)
			warn := findWarnEntry(entries)
			if warn == nil {
				t.Fatalf("expected structured WARN entry on non-timeout 500, got logs=%q", rawLogs)
			}
			durMs, ok := warn["duration_ms"].(float64)
			if !ok || durMs < 10 {
				t.Fatalf("expected duration_ms >= 10, got %+v", warn)
			}
			if warn["operation"] != tc.wantOperation ||
				warn["status"] != float64(http.StatusInternalServerError) ||
				warn["error_code"] != string(teamhubagentapi.AgentApiErrorCodeInternalError) ||
				warn["error_kind"] != string(teamhubagentapi.AgentApiErrorCodeInternalError) ||
				warn["stage"] != tc.wantStage ||
				warn["timeout"] != false {
				t.Fatalf("unexpected non-timeout 500 WARN entry: %+v", warn)
			}

			var foundError bool
			for _, entry := range entries {
				if entry["level"] == "ERROR" {
					foundError = true
					break
				}
			}
			if !foundError {
				t.Fatalf("expected ERROR log entry to remain emitted alongside WARN, got logs=%q", rawLogs)
			}
		})
	}
}
