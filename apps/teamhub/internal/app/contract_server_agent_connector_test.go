package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestConnectorAccountSelection(t *testing.T) {
	t.Parallel()
	connections := []agentconnectedapps.ConnectedApp{
		{ConnectionID: "gmail-one", AppKey: "gmail", Identity: "same@example.com"},
		{ConnectionID: "gmail-two", AppKey: "gmail", Identity: "same@example.com"},
		{ConnectionID: "same@example.com", AppKey: "gmail", Identity: "other@example.com"},
		{ConnectionID: "slack-one", AppKey: "slack", Identity: "same@example.com"},
	}
	selected, candidates := selectConnectorAccount(connections, "gmail", "same@example.com")
	if selected == nil || selected.ConnectionID != "same@example.com" || len(candidates) != 0 {
		t.Fatal("connection ID must take precedence over labels")
	}
	selected, candidates = selectConnectorAccount(connections[:2], "gmail", "same@example.com")
	if selected != nil || len(candidates) != 2 {
		t.Fatal("duplicate labels must not select an arbitrary account")
	}
	selected, candidates = selectConnectorAccount(connections, "gmail", "")
	if selected != nil || len(candidates) != 3 {
		t.Fatal("multiple accounts require an explicit selector")
	}
	selected, _ = selectConnectorAccount(connections, "slack", "")
	if selected == nil || selected.ConnectionID != "slack-one" {
		t.Fatal("single account should be selected within the requested app")
	}
	selected, candidates = selectConnectorAccount(connections, "gmail", "not-delegated")
	if selected != nil || len(candidates) != 0 {
		t.Fatal("unknown selector must request consent instead of falling back")
	}
	selected, candidates = selectConnectorAccount(connections, "gmail", "OTHER@Example.com")
	if selected == nil || selected.ConnectionID != "same@example.com" || len(candidates) != 0 {
		t.Fatal("identity labels must match case-insensitively")
	}
	selected, candidates = selectConnectorAccount(connections, "gmail", "Gmail-One")
	if selected != nil || len(candidates) != 0 {
		t.Fatal("connection IDs must match exactly")
	}
	stale := "external_connection_971b3337eee6a6b2cfcb96fe9431099d"
	selected, candidates = selectConnectorAccount(connections[3:], "slack", stale)
	if selected != nil || len(candidates) != 1 || candidates[0].ConnectionID != "slack-one" {
		t.Fatal("a stale connection ID must list the granted accounts instead of substituting one")
	}
	selected, candidates = selectConnectorAccount(connections, "notion", stale)
	if selected != nil || len(candidates) != 0 {
		t.Fatal("a stale connection ID without granted accounts must request consent")
	}
	selected, _ = selectConnectorAccount([]agentconnectedapps.ConnectedApp{{ConnectionID: "linear-one", AppKey: "linear"}}, "linear", "")
	if selected == nil || selected.ConnectionID != "linear-one" {
		t.Fatal("apps without dedicated commands must still select a delegated account")
	}
}

func TestConnectorAuthorizationPrompt(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ selector, want string }{
		{"", "Please connect and authorize your Outlook Mail account so I can continue."},
		{"work@example.com", "Please connect and authorize the Outlook Mail account work@example.com so I can continue."},
		{"external_connection_971b3337eee6a6b2cfcb96fe9431099d", "Please connect and authorize your Outlook Mail account so I can continue."},
	} {
		if got := connectorAuthorizationPrompt("Outlook Mail", tc.selector); got != tc.want {
			t.Errorf("selector %q: got %q", tc.selector, got)
		}
	}
}

type stubConnectorAuthorizer struct {
	auth agentauth.Authorization
	err  error
}

func (s stubConnectorAuthorizer) Authorize(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
	if s.err != nil {
		return agentauth.Authorization{}, s.err
	}
	return s.auth, nil
}

func (s stubConnectorAuthorizer) AuthorizeInTx(_ context.Context, _ pgx.Tx, _ string, _ string) (agentauth.Authorization, error) {
	if s.err != nil {
		return agentauth.Authorization{}, s.err
	}
	return s.auth, nil
}

type staticComposioConnectionLister struct {
	connections map[string][]externalsource.Connection
}

func (l staticComposioConnectionLister) ListConnections(_ context.Context, accountID string) ([]externalsource.Connection, error) {
	return append([]externalsource.Connection(nil), l.connections[accountID]...), nil
}

type zeroComposioConnectorFixture struct {
	app            *App
	engine         *gin.Engine
	directSvc      *directgoogle.Service
	selector       *agentconnectedapps.DirectGoogleToolkitSelector
	token          string
	postedCards    []typedcard.DecisionCommand
	rpcActionsSeen []string
}

func newZeroComposioConnectorFixture(
	t *testing.T,
	now time.Time,
	composioConns map[string][]externalsource.Connection,
) *zeroComposioConnectorFixture {
	t.Helper()

	repo := directgoogle.NewMemoryRepository()
	repo.GrantMember("tenant_zero", "acct_owner")

	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 23)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(rawKey))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	var lister directgoogle.ComposioConnectionLister
	if composioConns != nil {
		lister = staticComposioConnectionLister{connections: composioConns}
	}
	directSvc := directgoogle.NewWithRepository(repo, box, lister, slog.New(slog.DiscardHandler))
	directSvc.SetClock(func() time.Time { return now })

	fixture := &zeroComposioConnectorFixture{
		directSvc: directSvc,
		token:     "th_agent_" + strings.Repeat("Z", 43),
	}

	internalTok := strings.Join([]string{"zero", "composio", "tok", "1"}, "-")
	mockNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+internalTok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var reqBody struct {
			Action string `json:"action"`
		}
		if err := json.NewDecoder(r.Body).Decode(&reqBody); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		fixture.rpcActionsSeen = append(fixture.rpcActionsSeen, reqBody.Action)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"action":"`+reqBody.Action+`","result":{"ok":true,"action":"`+reqBody.Action+`"}}`)
	}))
	t.Cleanup(mockNode.Close)

	transport := directgoogle.NewHTTPTransport(mockNode.URL, internalTok, mockNode.Client(), slog.New(slog.DiscardHandler))
	resolver := staticDirectGoogleResolver{
		target: directgoogle.ComputerTarget{TenantID: "tenant_zero", OwnerActorID: "actor_owner", ComputerID: "comp_zero"},
	}
	directSvc.SetRPCBridge(directgoogle.NewRPCBridge(directSvc, resolver, transport, slog.New(slog.DiscardHandler)))

	selector := agentconnectedapps.NewDirectGoogleToolkitSelector(directSvc, slog.New(slog.DiscardHandler))
	fixture.selector = selector

	auth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_zero",
			AgentID:        "agent_zero",
			AgentActorID:   "actor_agent_zero",
			AgentType:      "anotherme",
			SponsorActorID: "actor_owner",
		},
		RoomID:           "room_zero",
		SponsorAccountID: "acct_owner",
	}

	application := &App{
		externalSources: externalsource.New(nil, nil), // ComposioAPIKey == "" -> ProviderConfigured() == false.
		googleDirect:    directSvc,
		agentAuth:       stubConnectorAuthorizer{auth: auth},
		logger:          slog.New(slog.DiscardHandler),
	}
	application.connectorAccountList = func(ctx context.Context, _ string) ([]agentconnectedapps.ConnectedApp, error) {
		virtuals, listErr := selector.ListConnections(ctx, "tenant_zero", "acct_owner", "actor_agent_zero", "", "")
		if listErr != nil {
			return nil, listErr
		}
		out := make([]agentconnectedapps.ConnectedApp, 0, len(virtuals))
		for _, conn := range virtuals {
			out = append(out, agentconnectedapps.ConnectedApp{
				ConnectionID: conn.ID,
				AppKey:       conn.AppKey,
				DisplayName:  conn.DisplayName,
				Identity:     conn.IdentityLabel,
			})
		}
		return out, nil
	}
	application.connectorBindTools = func(ctx context.Context, _ string, input agentconnectedapps.BindToolsInput) ([]agentconnectedapps.AppTool, error) {
		active, checkErr := application.directGoogleActionConfigured(ctx, "tenant_zero", "acct_owner", "execute_app_tool")
		if checkErr != nil {
			return nil, checkErr
		}
		if !active {
			return nil, agentauth.ErrProviderKeyRequired
		}
		conn, ok, resErr := selector.ResolveConnection(ctx, "tenant_zero", "acct_owner", "actor_agent_zero", input.ConnectionID)
		if resErr != nil {
			return nil, resErr
		}
		if !ok {
			return nil, &agentconnectedapps.Error{Code: "connection_not_found", Message: "not found"}
		}
		tk, matched, selErr := selector.Select(ctx, "tenant_zero", "acct_owner", conn.AppKey, conn.ID)
		if selErr != nil || !matched {
			return nil, &agentconnectedapps.Error{Code: "connection_not_active", Message: "inactive"}
		}
		tools := make([]agentconnectedapps.AppTool, 0, len(input.Slugs))
		for _, slug := range input.Slugs {
			tool, toolErr := tk.GetTool(ctx, slug, input.Version)
			if toolErr != nil {
				return nil, toolErr
			}
			tools = append(tools, agentconnectedapps.AppTool{
				ToolSlug:    tool.Slug,
				ToolVersion: tool.Version,
				Name:        tool.Name,
				Description: tool.Description,
				AppKey:      conn.AppKey,
				InputSchema: tool.InputParameters,
			})
		}
		return tools, nil
	}
	application.connectorCreateDecision = func(_ context.Context, _, _, _ string, _ []byte, command typedcard.DecisionCommand) (typedcard.CreateResult, error) {
		fixture.postedCards = append(fixture.postedCards, command)
		return typedcard.CreateResult{DecisionID: "decision_key_1", MessageID: "msg_key_1"}, nil
	}

	fixture.app = application
	fixture.engine = newAgentAPIContractTestEngine(application)
	return fixture
}

func (f *zeroComposioConnectorFixture) post(t *testing.T, path string, payload map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(encoded))
	req.Header.Set("Authorization", "Bearer "+f.token)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	f.engine.ServeHTTP(rec, req)
	return rec
}

func TestZeroComposioGoogleCLIBypassWhenDirectGoogleActive(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)
	fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)

	if fixture.app.externalSources.ProviderConfigured() {
		t.Fatal("fixture must start with Composio unconfigured")
	}

	secret := strings.Join([]string{"zero", "gdirect", "sec", "1"}, "-")
	statusConnected := httpapi.GoogleDirectOAuthStatusConnected
	email := "owner@example.test"
	expiresAt := fixedNow.Add(time.Hour)
	if _, err := fixture.directSvc.SaveConfig(ctx, "tenant_zero", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:       "111222333444-zero.apps.googleusercontent.com",
		ClientSecret:   &secret,
		Status:         &statusConnected,
		AccountEmail:   &email,
		TokenExpiresAt: &expiresAt,
		Scopes: []httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeCalendarReadonly,
			httpapi.GoogleDirectOAuthScopeDriveReadonly,
		},
	}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	// Verify gmail, google_calendar, and googledrive resolve, bind, search, and execute
	// end-to-end with ComposioAPIKey == "" when Direct Google OAuth is active.
	cases := []struct {
		appKey        string
		wantConnID    string
		toolSlug      string
		toolVersion   string
		expectedRPC   string
		expectedQuery string
	}{
		{
			appKey:        "gmail",
			wantConnID:    agentconnectedapps.DirectGoogleGmailConnectionID,
			toolSlug:      "GMAIL_FETCH_EMAILS",
			toolVersion:   "20261015_00",
			expectedRPC:   directgoogle.ActionGmailList,
			expectedQuery: "list messages",
		},
		{
			appKey:        "google_calendar",
			wantConnID:    agentconnectedapps.DirectGoogleCalendarConnectionID,
			toolSlug:      "GOOGLECALENDAR_EVENTS_LIST",
			toolVersion:   "20261010_00",
			expectedRPC:   directgoogle.ActionCalendarListEvents,
			expectedQuery: "calendar events",
		},
		{
			appKey:        "googledrive",
			wantConnID:    agentconnectedapps.DirectGoogleDriveConnectionID,
			toolSlug:      "GOOGLEDRIVE_FIND_FILE",
			toolVersion:   "20261001_00",
			expectedRPC:   directgoogle.ActionDriveListFiles,
			expectedQuery: "search files",
		},
	}

	for _, tc := range cases {
		rec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{"app_key": tc.appKey})
		if rec.Code != http.StatusOK {
			t.Fatalf("resolve %s: status=%d body=%s", tc.appKey, rec.Code, rec.Body.String())
		}
		var resolved struct {
			Status  string                            `json:"status"`
			Account teamhubagentapi.AgentConnectedApp `json:"account"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resolved); err != nil {
			t.Fatalf("decode resolve %s: %v", tc.appKey, err)
		}
		if resolved.Status != "ready" || resolved.Account.ConnectionId != tc.wantConnID || resolved.Account.AppKey != tc.appKey || resolved.Account.IdentityLabel != email {
			t.Fatalf("resolve %s = %+v", tc.appKey, resolved)
		}

		bindRec := fixture.post(t, "/api/agent/v1/apps/tools/bind", map[string]any{
			"connection_id": tc.wantConnID,
			"tool_version":  tc.toolVersion,
			"tool_slugs":    []string{tc.toolSlug},
		})
		if bindRec.Code != http.StatusOK {
			t.Fatalf("bind %s: status=%d body=%s", tc.appKey, bindRec.Code, bindRec.Body.String())
		}
		if !strings.Contains(bindRec.Body.String(), tc.toolSlug) {
			t.Fatalf("bind %s omitted tool slug %s: %s", tc.appKey, tc.toolSlug, bindRec.Body.String())
		}

		tk, matched, err := fixture.selector.Select(ctx, "tenant_zero", "acct_owner", tc.appKey, tc.wantConnID)
		if err != nil || !matched {
			t.Fatalf("select %s: matched=%v err=%v", tc.appKey, matched, err)
		}
		found, err := tk.SearchTools(ctx, tc.expectedQuery, 5)
		if err != nil || len(found) == 0 {
			t.Fatalf("search %s: found=%d err=%v", tc.appKey, len(found), err)
		}
		execRes, err := tk.ExecuteTool(ctx, tc.wantConnID, tc.toolSlug, tc.toolVersion, map[string]any{})
		if err != nil || !execRes.Successful {
			t.Fatalf("execute %s: res=%+v err=%v", tc.appKey, execRes, err)
		}
	}

	if len(fixture.postedCards) != 0 {
		t.Fatalf("expected 0 provider_key cards during Direct Google flow, got %d", len(fixture.postedCards))
	}
	if len(fixture.rpcActionsSeen) != 3 ||
		fixture.rpcActionsSeen[0] != directgoogle.ActionGmailList ||
		fixture.rpcActionsSeen[1] != directgoogle.ActionCalendarListEvents ||
		fixture.rpcActionsSeen[2] != directgoogle.ActionDriveListFiles {
		t.Fatalf("expected Direct Google RPC actions [gmail_list, calendar_list_events, drive_list_files], got %v", fixture.rpcActionsSeen)
	}

	// Stale external_connection_ selector lists the active Direct Google account instead of prompting for Composio.
	staleRec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{
		"app_key": "gmail",
		"account": "external_connection_stale1234567890",
	})
	if staleRec.Code != http.StatusOK || !strings.Contains(staleRec.Body.String(), `"status":"account_ambiguous"`) ||
		!strings.Contains(staleRec.Body.String(), agentconnectedapps.DirectGoogleGmailConnectionID) {
		t.Fatalf("stale selector on active Direct Google: status=%d body=%s", staleRec.Code, staleRec.Body.String())
	}

	// Non-Google Composio apps still prompt for a Composio API key even while Direct Google is active.
	for _, appKey := range []string{"slack", "higgsfield"} {
		cardsBefore := len(fixture.postedCards)
		rec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{"app_key": appKey})
		if rec.Code != http.StatusConflict {
			t.Fatalf("non-Google %s: status=%d body=%s, want 409", appKey, rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeProviderKeyRequired)
		if len(fixture.postedCards) != cardsBefore+1 || fixture.postedCards[cardsBefore].ProviderKey == nil || fixture.postedCards[cardsBefore].ProviderKey.AppKey != appKey {
			t.Fatalf("non-Google %s did not post provider_key card: %+v", appKey, fixture.postedCards)
		}
	}

	// Mismatched explicit account selector for gmail cannot open a second Composio account without a key.
	cardsBefore := len(fixture.postedCards)
	mismatchRec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{
		"app_key": "gmail",
		"account": "different@example.test",
	})
	if mismatchRec.Code != http.StatusConflict {
		t.Fatalf("mismatched gmail account without Composio: status=%d body=%s, want 409", mismatchRec.Code, mismatchRec.Body.String())
	}
	assertAgentAPIError(t, mismatchRec, teamhubagentapi.AgentApiErrorCodeProviderKeyRequired)
	if len(fixture.postedCards) != cardsBefore+1 {
		t.Fatalf("mismatched gmail account did not post provider_key card")
	}

	// Unknown apps still fail with 400 invalid_input.
	unknownRec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{"app_key": "unknown_app"})
	if unknownRec.Code != http.StatusBadRequest {
		t.Fatalf("unknown_app: status=%d body=%s, want 400", unknownRec.Code, unknownRec.Body.String())
	}
	assertAgentAPIError(t, unknownRec, teamhubagentapi.AgentApiErrorCodeInvalidInput)
}

func TestZeroComposioGoogleCLIPromptsForKeyWhenDirectGoogleInactiveOrUnscoped(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 22, 0, 0, 0, time.UTC)
	secret := strings.Join([]string{"zero", "inactive", "sec", "2"}, "-")
	email := "owner@example.test"

	t.Run("partial scope bypasses only enabled service", func(t *testing.T) {
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		statusConnected := httpapi.GoogleDirectOAuthStatusConnected
		expiresAt := fixedNow.Add(time.Hour)
		if _, err := fixture.directSvc.SaveConfig(ctx, "tenant_zero", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
			ClientId:       "111222333444-partial.apps.googleusercontent.com",
			ClientSecret:   &secret,
			Status:         &statusConnected,
			AccountEmail:   &email,
			TokenExpiresAt: &expiresAt,
			Scopes:         []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
		}); err != nil {
			t.Fatalf("SaveConfig: %v", err)
		}

		gmailRec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{"app_key": "gmail"})
		if gmailRec.Code != http.StatusOK || !strings.Contains(gmailRec.Body.String(), `"status":"ready"`) {
			t.Fatalf("scoped gmail: status=%d body=%s", gmailRec.Code, gmailRec.Body.String())
		}
		for _, unscoped := range []string{"google_calendar", "googledrive"} {
			rec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{"app_key": unscoped})
			if rec.Code != http.StatusConflict {
				t.Fatalf("unscoped %s: status=%d body=%s, want 409", unscoped, rec.Code, rec.Body.String())
			}
			assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeProviderKeyRequired)
		}
	})

	inactiveCases := []struct {
		name  string
		setup func(t *testing.T) *zeroComposioConnectorFixture
	}{
		{
			name: "not configured",
			setup: func(t *testing.T) *zeroComposioConnectorFixture {
				return newZeroComposioConnectorFixture(t, fixedNow, nil)
			},
		},
		{
			name: "configured but not connected",
			setup: func(t *testing.T) *zeroComposioConnectorFixture {
				f := newZeroComposioConnectorFixture(t, fixedNow, nil)
				statusConfigured := httpapi.GoogleDirectOAuthStatusConfigured
				if _, err := f.directSvc.SaveConfig(ctx, "tenant_zero", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
					ClientId:     "111222333444-cfg.apps.googleusercontent.com",
					ClientSecret: &secret,
					Status:       &statusConfigured,
					Scopes:       []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
				}); err != nil {
					t.Fatalf("SaveConfig: %v", err)
				}
				return f
			},
		},
		{
			name: "token expired",
			setup: func(t *testing.T) *zeroComposioConnectorFixture {
				f := newZeroComposioConnectorFixture(t, fixedNow, nil)
				statusConnected := httpapi.GoogleDirectOAuthStatusConnected
				expiredAt := fixedNow.Add(-time.Minute)
				if _, err := f.directSvc.SaveConfig(ctx, "tenant_zero", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
					ClientId:       "111222333444-exp.apps.googleusercontent.com",
					ClientSecret:   &secret,
					Status:         &statusConnected,
					AccountEmail:   &email,
					TokenExpiresAt: &expiredAt,
					Scopes:         []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
				}); err != nil {
					t.Fatalf("SaveConfig: %v", err)
				}
				return f
			},
		},
		{
			name: "bridge unavailable",
			setup: func(t *testing.T) *zeroComposioConnectorFixture {
				f := newZeroComposioConnectorFixture(t, fixedNow, nil)
				statusConnected := httpapi.GoogleDirectOAuthStatusConnected
				expiresAt := fixedNow.Add(time.Hour)
				if _, err := f.directSvc.SaveConfig(ctx, "tenant_zero", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
					ClientId:       "111222333444-nobridge.apps.googleusercontent.com",
					ClientSecret:   &secret,
					Status:         &statusConnected,
					AccountEmail:   &email,
					TokenExpiresAt: &expiresAt,
					Scopes:         []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
				}); err != nil {
					t.Fatalf("SaveConfig: %v", err)
				}
				f.directSvc.SetRPCBridge(nil)
				return f
			},
		},
		{
			name: "composio mode preferred over direct oauth",
			setup: func(t *testing.T) *zeroComposioConnectorFixture {
				f := newZeroComposioConnectorFixture(t, fixedNow, map[string][]externalsource.Connection{
					"acct_owner": {
						{ID: "external_connection_old_gmail", Provider: "gmail", Status: "active"},
						{ID: "external_connection_old_gcal", Provider: "google_calendar", Status: "active"},
						{ID: "external_connection_old_gdrive", Provider: "googledrive", Status: "active"},
					},
				})
				statusConnected := httpapi.GoogleDirectOAuthStatusConnected
				authComposio := directgoogle.AuthModeComposio
				expiresAt := fixedNow.Add(time.Hour)
				if _, err := f.directSvc.SaveConfig(ctx, "tenant_zero", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
					ClientId:       "111222333444-coexist.apps.googleusercontent.com",
					ClientSecret:   &secret,
					AuthMode:       &authComposio,
					Status:         &statusConnected,
					AccountEmail:   &email,
					TokenExpiresAt: &expiresAt,
					Scopes: []httpapi.GoogleDirectOAuthScope{
						httpapi.GoogleDirectOAuthScopeGmailReadonly,
						httpapi.GoogleDirectOAuthScopeCalendarReadonly,
						httpapi.GoogleDirectOAuthScopeDriveReadonly,
					},
				}); err != nil {
					t.Fatalf("SaveConfig: %v", err)
				}
				return f
			},
		},
	}

	for _, tc := range inactiveCases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := tc.setup(t)
			active, err := fixture.app.directGoogleActionConfigured(ctx, "tenant_zero", "acct_owner", "execute_app_tool")
			if err != nil || active {
				t.Fatalf("directGoogleActionConfigured = (%v, %v), want (false, nil)", active, err)
			}
			for _, appKey := range []string{"gmail", "google_calendar", "googledrive"} {
				rec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{"app_key": appKey})
				if rec.Code != http.StatusConflict {
					t.Fatalf("%s: status=%d body=%s, want 409", appKey, rec.Code, rec.Body.String())
				}
				assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeProviderKeyRequired)
			}
			bindRec := fixture.post(t, "/api/agent/v1/apps/tools/bind", map[string]any{
				"connection_id": agentconnectedapps.DirectGoogleGmailConnectionID,
				"tool_version":  "20261015_00",
				"tool_slugs":    []string{"GMAIL_FETCH_EMAILS"},
			})
			if bindRec.Code != http.StatusConflict {
				t.Fatalf("bind when inactive: status=%d body=%s, want 409", bindRec.Code, bindRec.Body.String())
			}
			assertAgentAPIError(t, bindRec, teamhubagentapi.AgentApiErrorCodeProviderKeyRequired)
		})
	}

	t.Run("invalid credential returns 401 before posting cards", func(t *testing.T) {
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		fixture.app.agentAuth = stubConnectorAuthorizer{err: agentauth.ErrCredentialInvalid}
		rec := fixture.post(t, "/api/agent/v1/apps/account", map[string]any{"app_key": "gmail"})
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("invalid credential: status=%d body=%s, want 401", rec.Code, rec.Body.String())
		}
		assertAgentAPIError(t, rec, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid)
		if len(fixture.postedCards) != 0 {
			t.Fatalf("invalid credential posted %d cards, want 0", len(fixture.postedCards))
		}
	})

	t.Run("ungranted general agent does not implicitly activate Sponsor Direct Google", func(t *testing.T) {
		fixture := newZeroComposioConnectorFixture(t, fixedNow, nil)
		statusConnected := httpapi.GoogleDirectOAuthStatusConnected
		expiresAt := fixedNow.Add(time.Hour)
		if _, err := fixture.directSvc.SaveConfig(ctx, "tenant_zero", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
			ClientId:       "111222333444-general.apps.googleusercontent.com",
			ClientSecret:   &secret,
			Status:         &statusConnected,
			AccountEmail:   &email,
			TokenExpiresAt: &expiresAt,
			Scopes:         []httpapi.GoogleDirectOAuthScope{httpapi.GoogleDirectOAuthScopeGmailReadonly},
		}); err != nil {
			t.Fatalf("SaveConfig: %v", err)
		}
		fixture.app.agentAuth = stubConnectorAuthorizer{
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_zero",
					AgentID:        "agent_general_1",
					AgentActorID:   "actor_general_1",
					AgentType:      "general",
					SponsorActorID: "actor_owner",
				},
				RoomID:           "room_zero",
				SponsorAccountID: "acct_owner",
			},
		}
		active, err := fixture.app.directGoogleActiveForToken(ctx, fixture.token, "gmail")
		if err != nil {
			t.Fatalf("directGoogleActiveForToken: %v", err)
		}
		if active {
			t.Fatal("general Agent must not implicitly activate Sponsor Direct Google without explicit grant")
		}
	})
}
