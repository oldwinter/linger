package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestConnectedAppsResponsesKeepWireShape(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		name, want string
		response   any
	}{
		{"empty connections", `{"connections":[]}`, agentListConnectedAppsResponse(nil)},
		{"empty tools", `{"tools":[]}`, agentSearchAppToolsResponse(nil)},
		{"tool schemas",
			`{"tools":[{"tool_slug":"NOTION_READ","tool_version":"20260911_00","name":"Read","description":"Read a page","app_key":"notion","input_schema":{"type":"object","required":["page_id"]},"output_schema":{},"available_connections":[{"connection_id":"connection_1","app_key":"notion","display_name":"Notion","identity_label":"Alice"}]}]}`,
			agentSearchAppToolsResponse([]agentconnectedapps.AppTool{{ToolSlug: "NOTION_READ", ToolVersion: "20260911_00", Name: "Read", Description: "Read a page", AppKey: "notion", InputSchema: map[string]any{"type": "object", "required": []string{"page_id"}}, AvailableConnections: []agentconnectedapps.ConnectedApp{{ConnectionID: "connection_1", AppKey: "notion", DisplayName: "Notion", Identity: "Alice"}}}})},
	} {
		t.Run(test.name, func(t *testing.T) {
			encoded, err := json.Marshal(test.response)
			if err != nil {
				t.Fatal(err)
			}
			var got, want map[string]any
			if err := json.Unmarshal(encoded, &got); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(test.want), &want); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("response=%s want=%s", encoded, test.want)
			}
		})
	}
}

// The CLI shows the Agent issues, never messages, so a domain error's issues
// reach the response.
func TestConnectedAppsErrorsCarryTheirIssues(t *testing.T) {
	t.Parallel()
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	issue := agentconnectedapps.Issue{Path: "tool_version", Code: "tool_version_unavailable", Message: "The pinned version is gone"}
	(&App{}).writeAgentConnectedAppsError(c, "bind connector tools", &agentconnectedapps.Error{Code: "tool_not_found", Message: issue.Message, Issues: []agentconnectedapps.Issue{issue}})
	var envelope struct {
		Error struct {
			Code   string
			Issues []map[string]string
		}
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	want := []map[string]string{{"path": issue.Path, "code": issue.Code, "message": issue.Message}}
	if recorder.Code != http.StatusNotFound || envelope.Error.Code != "tool_not_found" || !reflect.DeepEqual(envelope.Error.Issues, want) {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body)
	}
}

func TestConnectedAppsErrorsMapOutboundCircuitOpenTo429WithRetryAfter(t *testing.T) {
	t.Run("explicit retry_after rounds up and preserves structured code and issues", func(t *testing.T) {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		issue := agentconnectedapps.Issue{
			Path:    "outbound_guard",
			Code:    "outbound_circuit_open",
			Message: "Outbound calls to connector:github:search are temporarily paused; retry after 31s",
		}
		(&App{}).writeAgentConnectedAppsError(c, "execute_app_tool", &agentconnectedapps.Error{
			Code:       "outbound_circuit_open",
			Message:    issue.Message,
			Retryable:  true,
			RetryAfter: 30200 * time.Millisecond,
			Issues:     []agentconnectedapps.Issue{issue},
		})
		if recorder.Code != http.StatusTooManyRequests {
			t.Fatalf("status=%d want 429 body=%s", recorder.Code, recorder.Body.String())
		}
		if got := recorder.Header().Get("Retry-After"); got != "31" {
			t.Fatalf("Retry-After=%q want 31", got)
		}
		if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
			t.Fatalf("Cache-Control=%q want no-store", got)
		}
		var envelope struct {
			Error struct {
				Code      string              `json:"code"`
				Message   string              `json:"message"`
				RequestID string              `json:"request_id"`
				Issues    []map[string]string `json:"issues"`
			} `json:"error"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
			t.Fatal(err)
		}
		if envelope.Error.Code != "outbound_circuit_open" || envelope.Error.RequestID == "" {
			t.Fatalf("unexpected error envelope: %+v", envelope.Error)
		}
		wantIssues := []map[string]string{{"path": issue.Path, "code": issue.Code, "message": issue.Message}}
		if !reflect.DeepEqual(envelope.Error.Issues, wantIssues) {
			t.Fatalf("issues=%+v want %+v", envelope.Error.Issues, wantIssues)
		}
	})

	t.Run("zero retry_after enforces minimum 1s and fallback message", func(t *testing.T) {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		(&App{}).writeAgentConnectedAppsError(c, "execute_app_tool", &agentconnectedapps.Error{
			Code: "outbound_circuit_open",
		})
		if recorder.Code != http.StatusTooManyRequests {
			t.Fatalf("status=%d want 429 body=%s", recorder.Code, recorder.Body.String())
		}
		if got := recorder.Header().Get("Retry-After"); got != "1" {
			t.Fatalf("Retry-After=%q want 1", got)
		}
		if !strings.Contains(recorder.Body.String(), `"code":"outbound_circuit_open"`) ||
			!strings.Contains(recorder.Body.String(), "circuit breaker") {
			t.Fatalf("unexpected fallback body: %s", recorder.Body.String())
		}
	})

	t.Run("provider_rate_limited emits Retry-After when duration is present", func(t *testing.T) {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		(&App{}).writeAgentConnectedAppsError(c, "execute_app_tool", &agentconnectedapps.Error{
			Code:       "provider_rate_limited",
			Message:    "The connected app provider rate limited this request",
			Retryable:  true,
			RetryAfter: 12 * time.Second,
		})
		if recorder.Code != http.StatusTooManyRequests || recorder.Header().Get("Retry-After") != "12" {
			t.Fatalf("status=%d Retry-After=%q want 429 and 12", recorder.Code, recorder.Header().Get("Retry-After"))
		}
	})

	t.Run("other mapped codes keep existing status codes", func(t *testing.T) {
		for _, tc := range []struct {
			code       string
			wantStatus int
		}{
			{"invalid_input", http.StatusBadRequest},
			{"connection_not_found", http.StatusNotFound},
			{"tool_execution_failed", http.StatusConflict},
			{"provider_unavailable", http.StatusServiceUnavailable},
			{"unexpected_unknown_code", http.StatusInternalServerError},
		} {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			(&App{}).writeAgentConnectedAppsError(c, "execute_app_tool", &agentconnectedapps.Error{
				Code:    tc.code,
				Message: "test message",
			})
			if recorder.Code != tc.wantStatus {
				t.Errorf("code=%q status=%d want %d", tc.code, recorder.Code, tc.wantStatus)
			}
		}
	})
}

// Older macOS XProtect definitions match Mach-O binaries against MACOS.PIRRIT.TWEN
// when 3 of 5 signature strings are present. Because teamhub and migrate already
// contain two unrelated matches (from transcript_version_id and agent_id), all
// compiled Go sources, local module replacements (contracts/generated/go,
// skills), and embedded assets shipped into teamhub/migrate must avoid the third
// token in both paths and file contents.
func containsASCIIFold(haystack, lowerNeedle []byte) bool {
	if len(lowerNeedle) == 0 || len(haystack) < len(lowerNeedle) {
		return false
	}
	first := lowerNeedle[0]
	upperFirst := first
	if first >= 'a' && first <= 'z' {
		upperFirst = first - ('a' - 'A')
	}
	limit := len(haystack) - len(lowerNeedle)
	for i := 0; i <= limit; i++ {
		b := haystack[i]
		if b != first && b != upperFirst {
			continue
		}
		matched := true
		for j := 1; j < len(lowerNeedle); j++ {
			c := haystack[i+j]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != lowerNeedle[j] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func TestTeamHubSourcesAvoidLegacyXProtectToken(t *testing.T) {
	t.Parallel()
	moduleRoot := filepath.Join("..", "..")
	if _, err := os.Stat(filepath.Join(moduleRoot, "go.mod")); err != nil {
		t.Fatalf("locate apps/teamhub module root: %v", err)
	}
	repoRoot := filepath.Join(moduleRoot, "..", "..")
	forbidden := "agent_" + "connected"
	forbiddenBytes := []byte(forbidden)

	type scanRoot struct {
		dir       string
		label     string
		skipDir   func(relSlash, name string) bool
		checkFile func(relSlash string) bool
	}

	roots := []scanRoot{
		{
			dir:   moduleRoot,
			label: "apps/teamhub",
			skipDir: func(relSlash, name string) bool {
				return relSlash != "." && (strings.HasPrefix(name, ".") || relSlash == "tests" || relSlash == "vendor" || name == "testdata")
			},
			checkFile: func(relSlash string) bool {
				if strings.HasSuffix(relSlash, "_test.go") {
					return false
				}
				if strings.HasPrefix(relSlash, "internal/") {
					return true
				}
				return strings.HasSuffix(relSlash, ".go") || strings.HasSuffix(relSlash, ".sql")
			},
		},
		{
			dir:   filepath.Join(repoRoot, "contracts", "generated", "go"),
			label: "contracts/generated/go",
			skipDir: func(relSlash, name string) bool {
				return relSlash != "." && (strings.HasPrefix(name, ".") || name == "testdata")
			},
			checkFile: func(relSlash string) bool {
				return strings.HasSuffix(relSlash, ".go") && !strings.HasSuffix(relSlash, "_test.go")
			},
		},
		{
			dir:   filepath.Join(repoRoot, "skills"),
			label: "skills",
			skipDir: func(relSlash, name string) bool {
				// skills/embed.go embeds all:builtin (including dotfiles under builtin/).
				if relSlash == "builtin" || strings.HasPrefix(relSlash, "builtin/") {
					return false
				}
				return relSlash != "." && (strings.HasPrefix(name, ".") || name == "testdata")
			},
			checkFile: func(relSlash string) bool {
				if strings.HasPrefix(relSlash, "builtin/") {
					return true
				}
				return strings.HasSuffix(relSlash, ".go") && !strings.HasSuffix(relSlash, "_test.go")
			},
		},
	}

	scannedFiles := 0
	for _, root := range roots {
		if _, err := os.Stat(root.dir); err != nil {
			t.Fatalf("locate %s root: %v", root.label, err)
		}
		err := filepath.WalkDir(root.dir, func(current string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			rel, err := filepath.Rel(root.dir, current)
			if err != nil {
				return err
			}
			relSlash := filepath.ToSlash(rel)
			if entry.IsDir() {
				if root.skipDir(relSlash, entry.Name()) {
					return filepath.SkipDir
				}
				return nil
			}
			if !root.checkFile(relSlash) {
				return nil
			}
			scannedFiles++
			displayPath := root.label + "/" + relSlash
			if strings.Contains(strings.ToLower(displayPath), forbidden) {
				t.Errorf("source path %q contains forbidden XProtect false-positive token", displayPath)
			}
			content, err := os.ReadFile(current)
			if err != nil {
				return err
			}
			if containsASCIIFold(content, forbiddenBytes) {
				t.Errorf("source file %q contains forbidden XProtect false-positive token", displayPath)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s sources: %v", root.label, err)
		}
	}
	if scannedFiles == 0 {
		t.Fatal("expected at least one source or embedded asset file to be scanned")
	}
}

func TestSearchToolsDirectGoogleVsNonGoogleWithoutComposioKey(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 23, 0, 0, 0, time.UTC)
	fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)

	// Enable Direct Google OAuth ONLY for gmail (not google_calendar, googledrive, slack, or linear).
	secret := strings.Join([]string{"search", "edge", "sec", "1"}, "-")
	statusConnected := httpapi.GoogleDirectOAuthStatusConnected
	email := "owner@example.test"
	expiresAt := fixedNow.Add(time.Hour)
	if _, err := fixture.directSvc.SaveConfig(ctx, "tenant_zero", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:       "111222333444-search.apps.googleusercontent.com",
		ClientSecret:   &secret,
		Status:         &statusConnected,
		AccountEmail:   &email,
		TokenExpiresAt: &expiresAt,
		Scopes:         []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
	}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	// 1. Non-Google apps (slack, linear) explicitly passed to /apps/tools/search while
	// Composio is unconfigured must prompt for a Composio API key (409 provider_key_required),
	// NOT return 409 app_not_connected.
	for _, appKey := range []string{"slack", "linear"} {
		cardsBefore := len(fixture.postedCards)
		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   "send message",
			"app_key": appKey,
		})
		if rec.Code != http.StatusConflict {
			t.Fatalf("search app_key=%s: status=%d body=%s, want 409", appKey, rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeProviderKeyRequired)
		if len(fixture.postedCards) != cardsBefore+1 ||
			fixture.postedCards[cardsBefore].ProviderKey == nil ||
			fixture.postedCards[cardsBefore].ProviderKey.AppKey != appKey {
			t.Fatalf("search app_key=%s did not post provider_key card: %+v", appKey, fixture.postedCards)
		}
	}

	// 2. Unscoped Google service (google_calendar) when only gmail is enabled in Direct Google
	// also prompts for a Composio API key instead of returning 409 app_not_connected.
	cardsBefore := len(fixture.postedCards)
	calRec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
		"query":   "list events",
		"app_key": "google_calendar",
	})
	if calRec.Code != http.StatusConflict {
		t.Fatalf("search unscoped google_calendar: status=%d body=%s, want 409", calRec.Code, calRec.Body.String())
	}
	assertAgentAPIError(t, calRec, teamhubagentapi.AgentApiErrorCodeProviderKeyRequired)
	if len(fixture.postedCards) != cardsBefore+1 || fixture.postedCards[cardsBefore].ProviderKey.AppKey != "google_calendar" {
		t.Fatalf("search unscoped google_calendar did not post provider_key card: %+v", fixture.postedCards)
	}

	// 3. Active Direct Google service (gmail) and local Feishu Mail (feishu_mail)
	// bypass the Composio key gate without posting any provider_key card.
	for _, appKey := range []string{"gmail", externalsource.FeishuMailAppKey} {
		cardsBefore := len(fixture.postedCards)
		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   "list inbox",
			"app_key": appKey,
		})
		if len(fixture.postedCards) != cardsBefore {
			t.Fatalf("search app_key=%s unexpectedly posted a provider_key card", appKey)
		}
		if strings.Contains(rec.Body.String(), string(teamhubagentapi.AgentApiErrorCodeProviderKeyRequired)) {
			t.Fatalf("search app_key=%s unexpectedly returned provider_key_required: %s", appKey, rec.Body.String())
		}
		// Without a DB pool in this unit fixture, agentConnectedApps.Search returns 503 provider_unavailable
		// proving the request passed the Composio key gate cleanly.
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("search app_key=%s: status=%d body=%s, want 503 from nil-pool service", appKey, rec.Code, rec.Body.String())
		}
	}

	// 4. Invalid search inputs still fail with 400 invalid_input before posting any card.
	for _, bad := range []map[string]any{
		{"query": "", "app_key": "slack"},
		{"query": "hello", "app_key": "INVALID KEY!"},
		{"query": "hello", "app_key": "slack", "limit": 999},
	} {
		cardsBefore := len(fixture.postedCards)
		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", bad)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("bad search %v: status=%d body=%s, want 400", bad, rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeInvalidInput)
		if len(fixture.postedCards) != cardsBefore {
			t.Fatalf("bad search %v posted provider_key card", bad)
		}
	}

	// 5. Invalid agent credential fails with 401 before posting any card.
	t.Run("invalid credential returns 401", func(t *testing.T) {
		unauthFixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		unauthFixture.app.agentAuth = stubConnectorAuthorizer{err: agentauth.ErrCredentialInvalid}
		for _, appKey := range []string{"slack", "gmail"} {
			rec := unauthFixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
				"query":   "search",
				"app_key": appKey,
			})
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("unauth %s: status=%d body=%s, want 401", appKey, rec.Code, rec.Body.String())
			}
			assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid)
			if len(unauthFixture.postedCards) != 0 {
				t.Fatalf("unauth %s posted %d cards, want 0", appKey, len(unauthFixture.postedCards))
			}
		}
	})

	// 6. When Composio IS configured, non-Google app search does NOT emit provider_key_required.
	t.Run("configured composio skips provider_key_required", func(t *testing.T) {
		configuredFixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		composioClient, err := composio.New(composio.Config{
			APIKey:         strings.Join([]string{"test", "composio", "key", "1"}, "_"),
			BaseURL:        "https://backend.composio.dev",
			EnvironmentKey: "test",
		})
		if err != nil {
			t.Fatalf("composio.New: %v", err)
		}
		sources := externalsource.New(nil, composioClient)
		if err := sources.ConfigureManagedApps(ctx, composioClient, nil); err != nil {
			t.Fatalf("ConfigureManagedApps: %v", err)
		}
		configuredFixture.app.externalSources = sources
		if !configuredFixture.app.externalSources.ProviderConfigured() {
			t.Fatal("expected Composio provider to report configured")
		}
		rec := configuredFixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   "list channels",
			"app_key": "slack",
		})
		if len(configuredFixture.postedCards) != 0 {
			t.Fatalf("configured Composio posted %d cards, want 0", len(configuredFixture.postedCards))
		}
		if strings.Contains(rec.Body.String(), string(teamhubagentapi.AgentApiErrorCodeProviderKeyRequired)) {
			t.Fatalf("configured Composio returned provider_key_required: %s", rec.Body.String())
		}
	})
}

func TestSearchAppToolsLogsRedactedWarnOn503AndTimeout(t *testing.T) {
	t.Run("search endpoint emits redacted WARN on 503 without leaking query or token", func(t *testing.T) {
		fixedNow := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))

		const secretQuery = "find confidential-payroll-token-998877 in feishu"
		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   secretQuery,
			"app_key": externalsource.FeishuMailAppKey,
		})
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status=%d body=%s, want 503", rec.Code, rec.Body.String())
		}

		rawLogs := logBuf.String()
		if strings.Contains(rawLogs, secretQuery) || strings.Contains(rawLogs, "confidential-payroll-token-998877") {
			t.Fatalf("WARN log leaked user search query: %s", rawLogs)
		}
		if strings.Contains(rawLogs, "Bearer") || strings.Contains(rawLogs, "th_agt_") {
			t.Fatalf("WARN log leaked credential material: %s", rawLogs)
		}

		var entry map[string]any
		lines := strings.Split(strings.TrimSpace(rawLogs), "\n")
		if len(lines) == 0 || lines[0] == "" {
			t.Fatalf("expected structured WARN log on 503, got empty output")
		}
		if err := json.Unmarshal([]byte(lines[len(lines)-1]), &entry); err != nil {
			t.Fatalf("decode structured log: %v (raw=%s)", err, rawLogs)
		}
		if entry["level"] != "WARN" || entry["operation"] != "search_app_tools" {
			t.Fatalf("unexpected log level/operation: %+v", entry)
		}
		if entry["status"] != float64(http.StatusServiceUnavailable) || entry["error_code"] != "provider_unavailable" {
			t.Fatalf("unexpected log status/error_code: %+v", entry)
		}
		if entry["stage"] != "service_unavailable" {
			t.Fatalf("expected stage=service_unavailable, got %+v", entry)
		}
		if _, ok := entry["duration_ms"].(float64); !ok {
			t.Fatalf("expected numeric duration_ms in WARN log: %+v", entry)
		}
		if _, ok := entry["connection_count"].(float64); !ok {
			t.Fatalf("expected connection_count in WARN log: %+v", entry)
		}
		if _, ok := entry["app_count"].(float64); !ok {
			t.Fatalf("expected app_count in WARN log: %+v", entry)
		}
	})

	t.Run("list and execute endpoints emit redacted WARN with explicit stage on 503", func(t *testing.T) {
		fixedNow := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))

		listRec := fixture.post(t, "/api/agent/v1/apps/connections", map[string]any{})
		if listRec.Code != http.StatusServiceUnavailable {
			t.Fatalf("list status=%d body=%s, want 503", listRec.Code, listRec.Body.String())
		}
		var listEntry map[string]any
		if err := json.Unmarshal(bytes.TrimSpace(logBuf.Bytes()), &listEntry); err != nil {
			t.Fatalf("decode list log: %v raw=%q", err, logBuf.String())
		}
		if listEntry["level"] != "WARN" || listEntry["operation"] != "list_connected_apps" ||
			listEntry["stage"] != "service_unavailable" || listEntry["status"] != float64(http.StatusServiceUnavailable) {
			t.Fatalf("unexpected list WARN log: %+v", listEntry)
		}
		if _, ok := listEntry["duration_ms"].(float64); !ok {
			t.Fatalf("expected numeric duration_ms in list WARN log: %+v", listEntry)
		}
		if strings.Contains(logBuf.String(), fixture.token) || strings.Contains(logBuf.String(), "Bearer") {
			t.Fatalf("list WARN log leaked credential material: %s", logBuf.String())
		}

		logBuf.Reset()
		const secretArg = "secret-execute-payload-774411"
		execRec := fixture.post(t, "/api/agent/v1/apps/tools/execute", map[string]any{
			"connection_id": "conn_1",
			"tool_slug":     "GMAIL_LIST_MESSAGES",
			"tool_version":  "20260911_00",
			"arguments":     map[string]any{"query": secretArg},
		})
		if execRec.Code != http.StatusServiceUnavailable {
			t.Fatalf("execute status=%d body=%s, want 503", execRec.Code, execRec.Body.String())
		}
		if strings.Contains(logBuf.String(), secretArg) || strings.Contains(logBuf.String(), fixture.token) {
			t.Fatalf("execute WARN log leaked arguments or credential material: %s", logBuf.String())
		}
		var execEntry map[string]any
		if err := json.Unmarshal(bytes.TrimSpace(logBuf.Bytes()), &execEntry); err != nil {
			t.Fatalf("decode execute log: %v raw=%q", err, logBuf.String())
		}
		if execEntry["level"] != "WARN" || execEntry["operation"] != "execute_app_tool" ||
			execEntry["stage"] != "service_unavailable" || execEntry["status"] != float64(http.StatusServiceUnavailable) {
			t.Fatalf("unexpected execute WARN log: %+v", execEntry)
		}
		if _, ok := execEntry["duration_ms"].(float64); !ok {
			t.Fatalf("expected numeric duration_ms in execute WARN log: %+v", execEntry)
		}
	})

	t.Run("resolve connector account logs actual elapsed duration_ms and virtual_connections stage on 503", func(t *testing.T) {
		fixedNow := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
		fixture.app.connectorAccountList = func(context.Context, string) ([]agentconnectedapps.ConnectedApp, error) {
			time.Sleep(25 * time.Millisecond)
			return nil, errors.Join(&agentconnectedapps.Error{
				Code:            "provider_unavailable",
				Message:         "The connected app provider is unavailable",
				Retryable:       true,
				Stage:           "virtual_connections",
				ConnectionCount: 2,
				AppCount:        2,
			}, context.DeadlineExceeded)
		}

		rec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{
			"app_key": externalsource.FeishuMailAppKey,
		})
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("resolve-account status=%d body=%s, want 503", rec.Code, rec.Body.String())
		}
		var entry map[string]any
		if err := json.Unmarshal(bytes.TrimSpace(logBuf.Bytes()), &entry); err != nil {
			t.Fatalf("decode resolve-account log: %v raw=%q", err, logBuf.String())
		}
		durMs, ok := entry["duration_ms"].(float64)
		if !ok || durMs < 15 {
			t.Fatalf("expected elapsed duration_ms >= 15, got %+v", entry)
		}
		if entry["stage"] != "virtual_connections" || entry["error_kind"] != "deadline_exceeded" ||
			entry["timeout"] != true || entry["connection_count"] != float64(2) || entry["app_count"] != float64(2) {
			t.Fatalf("unexpected resolve-account WARN log: %+v", entry)
		}
	})

	t.Run("503 wrapping DeadlineExceeded logs timeout classification, elapsed duration, and stage counts across operations", func(t *testing.T) {
		for _, op := range []string{"list_connected_apps", "search_app_tools", "execute_app_tool"} {
			var logBuf bytes.Buffer
			app := &App{logger: slog.New(slog.NewJSONHandler(&logBuf, nil))}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "req_503_"+op)

			err := errors.Join(&agentconnectedapps.Error{
				Code:            "provider_unavailable",
				Message:         "The connected app provider is unavailable",
				Retryable:       true,
				Stage:           "virtual_connections",
				ConnectionCount: 5,
				AppCount:        4,
			}, context.DeadlineExceeded)
			app.writeAgentConnectedAppsErrorWithDuration(c, op, err, 37*time.Millisecond)
			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("%s status=%d want 503", op, rec.Code)
			}
			var entry map[string]any
			if decodeErr := json.Unmarshal(bytes.TrimSpace(logBuf.Bytes()), &entry); decodeErr != nil {
				t.Fatalf("%s decode log: %v raw=%q", op, decodeErr, logBuf.String())
			}
			if entry["level"] != "WARN" || entry["operation"] != op || entry["request_id"] != "req_503_"+op ||
				entry["stage"] != "virtual_connections" || entry["error_kind"] != "deadline_exceeded" ||
				entry["timeout"] != true || entry["connection_count"] != float64(5) ||
				entry["app_count"] != float64(4) || entry["duration_ms"] != float64(37) {
				t.Fatalf("%s unexpected timeout WARN log: %+v", op, entry)
			}
		}
	})

	t.Run("non-503 non-timeout errors do not emit unavailable WARN", func(t *testing.T) {
		var logBuf bytes.Buffer
		app := &App{logger: slog.New(slog.NewJSONHandler(&logBuf, nil))}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		app.writeAgentConnectedAppsError(c, "search_app_tools", &agentconnectedapps.Error{
			Code:    "app_not_connected",
			Message: "No active delegated connected app matches this search",
		})
		if rec.Code != http.StatusConflict {
			t.Fatalf("status=%d want 409", rec.Code)
		}
		if logBuf.Len() != 0 {
			t.Fatalf("unexpected log for 409 error: %s", logBuf.String())
		}
	})
}

type delayedConnectorAuthorizer struct {
	delay time.Duration
	auth  agentauth.Authorization
	err   error
}

func (d delayedConnectorAuthorizer) Authorize(ctx context.Context, _ string, _ string) (agentauth.Authorization, error) {
	if d.delay > 0 {
		timer := time.NewTimer(d.delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return agentauth.Authorization{}, ctx.Err()
		case <-timer.C:
		}
	}
	if d.err != nil {
		return agentauth.Authorization{}, d.err
	}
	return d.auth, nil
}

func (d delayedConnectorAuthorizer) AuthorizeInTx(ctx context.Context, _ pgx.Tx, token string, action string) (agentauth.Authorization, error) {
	return d.Authorize(ctx, token, action)
}

func parseJSONLogEntries(t *testing.T, raw string) []map[string]any {
	t.Helper()
	var entries []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("decode JSON log line %q: %v", line, err)
		}
		entries = append(entries, entry)
	}
	return entries
}

func findWarnEntry(entries []map[string]any) map[string]any {
	for _, entry := range entries {
		if entry["level"] == "WARN" {
			return entry
		}
	}
	return nil
}

func TestDirectGooglePreAuthLogsRedactedWarnOn503AndTimeout(t *testing.T) {
	fixedNow := time.Date(2026, 12, 27, 2, 0, 0, 0, time.UTC)

	t.Run("search PG 08006 returns 503 and emits sanitized structured WARN", func(t *testing.T) {
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
		const secretPGDetail = "pg-secret-dsn-password-5511"
		const secretQuery = "find secret-payroll-4422 in gmail"
		fixture.app.agentAuth = delayedConnectorAuthorizer{
			delay: 15 * time.Millisecond,
			err:   fmt.Errorf("connect: %w", &pgconn.PgError{Code: "08006", Message: secretPGDetail}),
		}

		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   secretQuery,
			"app_key": "gmail",
		})
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status=%d body=%s, want 503", rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable)
		if len(fixture.postedCards) != 0 {
			t.Fatalf("expected 0 provider_key cards on PG 08006, got %d", len(fixture.postedCards))
		}

		rawLogs := logBuf.String()
		for _, forbidden := range []string{secretQuery, secretPGDetail, fixture.token, "Bearer"} {
			if strings.Contains(rawLogs, forbidden) || strings.Contains(rec.Body.String(), forbidden) {
				t.Fatalf("leaked %q in logs=%s body=%s", forbidden, rawLogs, rec.Body.String())
			}
		}

		entries := parseJSONLogEntries(t, rawLogs)
		warn := findWarnEntry(entries)
		if warn == nil {
			t.Fatalf("expected structured WARN log for PG 08006 503, got logs=%q", rawLogs)
		}
		durMs, ok := warn["duration_ms"].(float64)
		if !ok || durMs < 10 {
			t.Fatalf("expected elapsed duration_ms >= 10, got %+v", warn)
		}
		if warn["operation"] != "search_app_tools" ||
			warn["status"] != float64(http.StatusServiceUnavailable) ||
			warn["error_code"] != string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable) ||
			warn["error_kind"] != string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable) ||
			warn["stage"] != "direct_google_preauth" ||
			warn["timeout"] != false ||
			warn["connection_count"] != float64(0) ||
			warn["app_count"] != float64(0) {
			t.Fatalf("unexpected PG 08006 preauth WARN entry: %+v", warn)
		}
	})

	t.Run("search DeadlineExceeded preserves 500 and emits sanitized structured WARN", func(t *testing.T) {
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		var logBuf bytes.Buffer
		fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
		const secretErrDetail = "secret-preauth-token-9933"
		const secretQuery = "find confidential-merger-6611"
		fixture.app.agentAuth = delayedConnectorAuthorizer{
			delay: 15 * time.Millisecond,
			err:   fmt.Errorf("direct google preauth %s: %w", secretErrDetail, context.DeadlineExceeded),
		}

		rec := fixture.post(t, "/api/agent/v1/apps/tools/search", map[string]any{
			"query":   secretQuery,
			"app_key": "gmail",
		})
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("status=%d body=%s, want 500", rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeInternalError)
		if len(fixture.postedCards) != 0 {
			t.Fatalf("expected 0 provider_key cards on DeadlineExceeded, got %d", len(fixture.postedCards))
		}

		rawLogs := logBuf.String()
		for _, forbidden := range []string{secretQuery, secretErrDetail, fixture.token, "Bearer"} {
			if strings.Contains(rawLogs, forbidden) || strings.Contains(rec.Body.String(), forbidden) {
				t.Fatalf("leaked %q in logs=%s body=%s", forbidden, rawLogs, rec.Body.String())
			}
		}

		entries := parseJSONLogEntries(t, rawLogs)
		warn := findWarnEntry(entries)
		if warn == nil {
			t.Fatalf("expected structured WARN log on DeadlineExceeded preauth timeout, got logs=%q", rawLogs)
		}
		durMs, ok := warn["duration_ms"].(float64)
		if !ok || durMs < 10 {
			t.Fatalf("expected elapsed duration_ms >= 10, got %+v", warn)
		}
		if warn["operation"] != "search_app_tools" ||
			warn["status"] != float64(http.StatusInternalServerError) ||
			warn["error_code"] != string(teamhubagentapi.AgentApiErrorCodeInternalError) ||
			warn["error_kind"] != "deadline_exceeded" ||
			warn["stage"] != "direct_google_preauth" ||
			warn["timeout"] != true ||
			warn["connection_count"] != float64(0) ||
			warn["app_count"] != float64(0) {
			t.Fatalf("unexpected DeadlineExceeded preauth WARN entry: %+v", warn)
		}
	})

	t.Run("resolve connector account preauth emits sanitized WARN on PG 08006 and DeadlineExceeded", func(t *testing.T) {
		for _, tc := range []struct {
			name          string
			err           error
			wantStatus    int
			wantCode      teamhubagentapi.AgentApiErrorCode
			wantErrorKind string
			wantTimeout   bool
		}{
			{
				name:          "pg 08006",
				err:           fmt.Errorf("connect: %w", &pgconn.PgError{Code: "08006", Message: "pg-secret-resolve"}),
				wantStatus:    http.StatusServiceUnavailable,
				wantCode:      teamhubagentapi.AgentApiErrorCodeDependencyUnavailable,
				wantErrorKind: string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable),
				wantTimeout:   false,
			},
			{
				name:          "deadline exceeded",
				err:           fmt.Errorf("resolve timeout secret-resolve-token: %w", context.DeadlineExceeded),
				wantStatus:    http.StatusInternalServerError,
				wantCode:      teamhubagentapi.AgentApiErrorCodeInternalError,
				wantErrorKind: "deadline_exceeded",
				wantTimeout:   true,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
				var logBuf bytes.Buffer
				fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
				fixture.app.agentAuth = delayedConnectorAuthorizer{delay: 15 * time.Millisecond, err: tc.err}

				rec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{"app_key": "gmail"})
				if rec.Code != tc.wantStatus {
					t.Fatalf("status=%d body=%s, want %d", rec.Code, rec.Body.String(), tc.wantStatus)
				}
				assertAgentAPIError(t, rec, tc.wantCode)
				rawLogs := logBuf.String()
				if strings.Contains(rawLogs, "pg-secret-resolve") || strings.Contains(rawLogs, "secret-resolve-token") || strings.Contains(rawLogs, fixture.token) {
					t.Fatalf("resolve connector account preauth leaked secret: %s", rawLogs)
				}
				warn := findWarnEntry(parseJSONLogEntries(t, rawLogs))
				if warn == nil {
					t.Fatalf("expected structured WARN log, got %q", rawLogs)
				}
				durMs, ok := warn["duration_ms"].(float64)
				if !ok || durMs < 10 {
					t.Fatalf("expected duration_ms >= 10, got %+v", warn)
				}
				if warn["operation"] != "resolve connector account" ||
					warn["status"] != float64(tc.wantStatus) ||
					warn["error_code"] != string(tc.wantCode) ||
					warn["error_kind"] != tc.wantErrorKind ||
					warn["stage"] != "direct_google_preauth" ||
					warn["timeout"] != tc.wantTimeout {
					t.Fatalf("unexpected resolve preauth WARN entry: %+v", warn)
				}
			})
		}
	})
}

func TestExecuteAppToolTimeoutLogsExplicitStageWithoutSecrets(t *testing.T) {
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
		wantStage  string
		wantConns  int
		wantApps   int
	}{
		{
			name: "GMAIL_SEND_DRAFT draft-read timeout logs read_draft on 503",
			err: errors.Join(&agentconnectedapps.Error{
				Code:            "provider_unavailable",
				Message:         "The connected app provider is unavailable",
				Retryable:       true,
				Stage:           "read_draft",
				ConnectionCount: 1,
				AppCount:        1,
			}, fmt.Errorf("draft body secret-draft-8833: %w", context.DeadlineExceeded)),
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "provider_unavailable",
			wantStage:  "read_draft",
			wantConns:  1,
			wantApps:   1,
		},
		{
			name: "GMAIL_FETCH_EMAILS execute-dispatch timeout logs execute_tool on 409",
			err: errors.Join(&agentconnectedapps.Error{
				Code:            "tool_execution_failed",
				Message:         "The connected app tool result is uncertain and must not be retried automatically",
				Stage:           "execute_tool",
				ConnectionCount: 1,
				AppCount:        1,
			}, fmt.Errorf("fetch query secret-inbox-7711: %w", context.DeadlineExceeded)),
			wantStatus: http.StatusConflict,
			wantCode:   "tool_execution_failed",
			wantStage:  "execute_tool",
			wantConns:  1,
			wantApps:   1,
		},
		{
			name: "execute authorization timeout logs authorize on 500",
			err: errors.Join(&agentconnectedapps.Error{
				Code:            "internal_error",
				Message:         "TeamHub could not complete the connected app operation",
				Retryable:       true,
				Stage:           "authorize",
				ConnectionCount: 1,
				AppCount:        1,
			}, fmt.Errorf("auth token secret-bearer-9911: %w", context.DeadlineExceeded)),
			wantStatus: http.StatusInternalServerError,
			wantCode:   "internal_error",
			wantStage:  "authorize",
			wantConns:  1,
			wantApps:   1,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logBuf bytes.Buffer
			app := &App{logger: slog.New(slog.NewJSONHandler(&logBuf, nil))}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "req_exec_"+tc.wantStage)

			app.writeAgentConnectedAppsErrorWithDuration(c, "execute_app_tool", tc.err, 42*time.Millisecond)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d body=%s, want %d", rec.Code, rec.Body.String(), tc.wantStatus)
			}
			rawLogs := logBuf.String()
			for _, secret := range []string{"secret-draft-8833", "secret-inbox-7711", "secret-bearer-9911"} {
				if strings.Contains(rawLogs, secret) || strings.Contains(rec.Body.String(), secret) {
					t.Fatalf("leaked secret %q in logs=%s body=%s", secret, rawLogs, rec.Body.String())
				}
			}
			warn := findWarnEntry(parseJSONLogEntries(t, rawLogs))
			if warn == nil {
				t.Fatalf("expected structured WARN entry, got %q", rawLogs)
			}
			if warn["stage"] == "unknown" || warn["stage"] != tc.wantStage {
				t.Fatalf("stage=%v want %q (entry=%+v)", warn["stage"], tc.wantStage, warn)
			}
			if warn["operation"] != "execute_app_tool" ||
				warn["status"] != float64(tc.wantStatus) ||
				warn["error_code"] != tc.wantCode ||
				warn["error_kind"] != "deadline_exceeded" ||
				warn["timeout"] != true ||
				warn["connection_count"] != float64(tc.wantConns) ||
				warn["app_count"] != float64(tc.wantApps) ||
				warn["duration_ms"] != float64(42) {
				t.Fatalf("unexpected execute timeout WARN entry: %+v", warn)
			}
		})
	}
}

func TestResolveConnectorAccountAuthBeforeDecode(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 27, 8, 0, 0, 0, time.UTC)

	invalidPayloads := []struct {
		name string
		raw  string
	}{
		{name: "malformed json", raw: "{not-json"},
		{name: "invalid app_key", raw: `{"app_key":" bad key \n"}`},
		{name: "empty app_key", raw: `{"app_key":""}`},
	}

	t.Run("invalid and unauthorized credentials reject without reading request body", func(t *testing.T) {
		for _, authCase := range []struct {
			name       string
			err        error
			wantStatus int
			wantCode   teamhubagentapi.AgentApiErrorCode
		}{
			{
				name:       "invalid credential returns 401",
				err:        agentauth.ErrCredentialInvalid,
				wantStatus: http.StatusUnauthorized,
				wantCode:   teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid,
			},
			{
				name:       "forbidden credential returns 403",
				err:        agentauth.ErrForbidden,
				wantStatus: http.StatusForbidden,
				wantCode:   teamhubagentapi.AgentApiErrorCodeOperationForbidden,
			},
			{
				name:       "invalid auth target returns 400 invalid_request",
				err:        agentauth.ErrInvalid,
				wantStatus: http.StatusBadRequest,
				wantCode:   teamhubagentapi.AgentApiErrorCodeInvalidRequest,
			},
		} {
			for _, payload := range invalidPayloads {
				t.Run(authCase.name+" "+payload.name, func(t *testing.T) {
					fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
					var logBuf bytes.Buffer
					fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
					fixture.app.agentAuth = stubConnectorAuthorizer{err: authCase.err}

					body := &countingReadCloser{r: strings.NewReader(payload.raw)}
					req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/apps/account", body)
					req.Header.Set("Authorization", "Bearer "+fixture.token)
					req.Header.Set("Content-Type", "application/json")
					rec := httptest.NewRecorder()
					fixture.engine.ServeHTTP(rec, req)

					if rec.Code != authCase.wantStatus {
						t.Fatalf("status=%d body=%s, want %d", rec.Code, rec.Body.String(), authCase.wantStatus)
					}
					assertAgentAPIError(t, rec, authCase.wantCode)
					if gotBytes := body.n.Load(); gotBytes != 0 {
						t.Fatalf("request body read %d bytes before auth rejection, want 0", gotBytes)
					}
					if len(fixture.postedCards) != 0 {
						t.Fatalf("posted %d cards on auth failure, want 0", len(fixture.postedCards))
					}
					if warn := findWarnEntry(parseJSONLogEntries(t, logBuf.String())); warn != nil {
						t.Fatalf("unexpected WARN log for client auth error: %+v", warn)
					}
				})
			}
		}
	})

	t.Run("read_only_sweep rejects with 403 without reading request body", func(t *testing.T) {
		for _, payload := range invalidPayloads {
			t.Run(payload.name, func(t *testing.T) {
				fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
				var logBuf bytes.Buffer
				fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
				sweepAuth := agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_zero",
						AgentID:        "agent_zero",
						AgentActorID:   "actor_agent_zero",
						AgentType:      "anotherme",
						SponsorActorID: "actor_owner",
					},
					RoomID:           "room_zero",
					SponsorAccountID: "acct_owner",
					PolicyMode:       agentcredential.PolicyModeReadOnlySweep,
				}
				fixture.app.agentAuth = stubConnectorAuthorizer{auth: sweepAuth}

				body := &countingReadCloser{r: strings.NewReader(payload.raw)}
				req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/apps/account", body)
				req.Header.Set("Authorization", "Bearer "+fixture.token)
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				fixture.engine.ServeHTTP(rec, req)

				if rec.Code != http.StatusForbidden {
					t.Fatalf("status=%d body=%s, want 403", rec.Code, rec.Body.String())
				}
				assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeOperationForbidden)
				if gotBytes := body.n.Load(); gotBytes != 0 {
					t.Fatalf("request body read %d bytes for read_only_sweep, want 0", gotBytes)
				}
				if len(fixture.postedCards) != 0 {
					t.Fatalf("posted %d cards for read_only_sweep, want 0", len(fixture.postedCards))
				}
			})
		}
	})

	t.Run("server auth failures on malformed json still return 503 or 500 with authorize stage", func(t *testing.T) {
		for _, tc := range []struct {
			name          string
			err           error
			wantStatus    int
			wantCode      teamhubagentapi.AgentApiErrorCode
			wantErrorKind string
			wantTimeout   bool
		}{
			{
				name:          "pg 08006 returns 503",
				err:           fmt.Errorf("connect: %w", &pgconn.PgError{Code: "08006", Message: "pg-secret-malformed"}),
				wantStatus:    http.StatusServiceUnavailable,
				wantCode:      teamhubagentapi.AgentApiErrorCodeDependencyUnavailable,
				wantErrorKind: string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable),
				wantTimeout:   false,
			},
			{
				name:          "deadline exceeded returns 500",
				err:           fmt.Errorf("timeout secret-malformed-token: %w", context.DeadlineExceeded),
				wantStatus:    http.StatusInternalServerError,
				wantCode:      teamhubagentapi.AgentApiErrorCodeInternalError,
				wantErrorKind: "deadline_exceeded",
				wantTimeout:   true,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
				var logBuf bytes.Buffer
				fixture.app.logger = slog.New(slog.NewJSONHandler(&logBuf, nil))
				fixture.app.agentAuth = delayedConnectorAuthorizer{delay: 15 * time.Millisecond, err: tc.err}

				req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/apps/account", strings.NewReader("{not-json"))
				req.Header.Set("Authorization", "Bearer "+fixture.token)
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				fixture.engine.ServeHTTP(rec, req)

				if rec.Code != tc.wantStatus {
					t.Fatalf("status=%d body=%s, want %d", rec.Code, rec.Body.String(), tc.wantStatus)
				}
				assertAgentAPIError(t, rec, tc.wantCode)
				rawLogs := logBuf.String()
				if strings.Contains(rawLogs, "pg-secret-malformed") || strings.Contains(rawLogs, "secret-malformed-token") || strings.Contains(rawLogs, fixture.token) {
					t.Fatalf("server auth failure WARN leaked secret: %s", rawLogs)
				}
				warn := findWarnEntry(parseJSONLogEntries(t, rawLogs))
				if warn == nil {
					t.Fatalf("expected structured WARN log, got %q", rawLogs)
				}
				if warn["operation"] != "resolve connector account" ||
					warn["status"] != float64(tc.wantStatus) ||
					warn["error_code"] != string(tc.wantCode) ||
					warn["error_kind"] != tc.wantErrorKind ||
					warn["stage"] != "authorize" ||
					warn["timeout"] != tc.wantTimeout {
					t.Fatalf("unexpected server auth failure WARN entry: %+v", warn)
				}
			})
		}
	})
}
