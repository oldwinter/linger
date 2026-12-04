package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestConnectedAppsResponsesKeepWireShape(t *testing.T) {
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
	gin.SetMode(gin.TestMode)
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

func TestSearchToolsDirectGoogleVsNonGoogleWithoutComposioKey(t *testing.T) {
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
